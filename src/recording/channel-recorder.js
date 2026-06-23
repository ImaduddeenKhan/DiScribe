'use strict';
/**
 * channel-recorder.js — Per-channel voice capture lifecycle
 * ===========================================================
 * Handles joining a voice channel, subscribing to per-user audio streams,
 * periodic buffer flushing to Deepgram, and clean disconnection.
 */

const cfg = require('../core/settings');
const { log, describeError } = require('../core/log-writer');
const { downmixToMono, encodeAsWav } = require('../audio/pcm-processing');
const { resolveSpeakerState, ingestMonoFrame, drainMemberBuffer } = require('../audio/voice-activity');
const { transcribeAudio } = require('../speech/recognition-client');
const { persistToDocumentStore } = require('../storage/document-store');
const { syncToCloudDrive, blockUploads, isUploadBlocked } = require('../storage/cloud-drive');

const prism = require('prism-media');
const {
    EmbedBuilder,
    AttachmentBuilder,
} = require('discord.js');
const {
    joinVoiceChannel,
    getVoiceConnection,
    VoiceConnectionStatus,
    EndBehaviorType,
    entersState,
} = require('@discordjs/voice');

// ─── Voice connection with retry ──────────────────────────────────────────────

function describeConnectionFailure(err) {
    const msg = String(err?.message ?? '').toLowerCase();
    if (msg.includes('aborted') || msg.includes('timed out')) {
        return 'Voice gateway timeout. Check bot channel permissions (View Channel + Connect + Speak), server/network UDP reachability, and ensure only one bot process is running.';
    }
    return err?.message ?? 'Unknown voice connection error';
}

async function establishVoiceLink(guild, voiceChannel, maxRetries = 2, groupTag = undefined) {
    let lastFailure = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const priorLink = getVoiceConnection(guild.id, groupTag);
        if (priorLink) {
            const sameTarget = priorLink.joinConfig.channelId === voiceChannel.id;
            if (sameTarget && priorLink.state.status === VoiceConnectionStatus.Ready) {
                return priorLink;
            }
            try { priorLink.destroy(); } catch { /* ignore */ }
            await new Promise(resolve => setTimeout(resolve, 250));
        }

        const opts = {
            channelId:      voiceChannel.id,
            guildId:        guild.id,
            adapterCreator: guild.voiceAdapterCreator,
            selfDeaf:       false,
            selfMute:       true,
        };
        if (groupTag) opts.group = groupTag;

        const link = joinVoiceChannel(opts);

        link.on('error', (err) => {
            log.error('Voice link error in #%s (%s): %s', voiceChannel.name, guild.name, err.message);
        });

        try {
            await entersState(link, VoiceConnectionStatus.Ready, cfg.VOICE_CONNECT_DEADLINE_MS);
            await new Promise(resolve => setTimeout(resolve, 250));
            return link;
        } catch (err) {
            lastFailure = err;
            try { link.destroy(); } catch { /* ignore */ }
            log.warn(
                'Voice connect attempt %d/%d failed in #%s (%s): %s',
                attempt, maxRetries, voiceChannel.name, guild.name,
                describeConnectionFailure(err),
            );
            if (attempt < maxRetries) {
                await new Promise(resolve => setTimeout(resolve, 1_500));
            }
        }
    }

    throw lastFailure ?? new Error('Unable to establish voice connection');
}

// ─── Per-user audio stream attachment ─────────────────────────────────────────

function attachSpeakerStream(receiver, memberId, speakerBuffers, speakerStates, activeStreams) {
    if (activeStreams.has(memberId)) return;
    const state = resolveSpeakerState(speakerStates, memberId);
    if (state.cooldownUntil > Date.now()) return;

    const audioInput = receiver.subscribe(memberId, {
        end: {
            behavior: EndBehaviorType.AfterSilence,
            duration: cfg.SILENCE_TIMEOUT_MS,
        },
    });

    const opusDecoder = new prism.opus.Decoder({
        rate:      cfg.PCM_SAMPLE_RATE,
        channels:  cfg.PCM_INPUT_CHANNELS,
        frameSize: 960,          // 20 ms frames at 48 kHz
    });

    audioInput.pipe(opusDecoder);
    state.cooldownUntil = 0;

    let tornDown = false;
    const teardown = () => {
        if (tornDown) return;
        tornDown = true;
        activeStreams.delete(memberId);
        try { audioInput.unpipe(opusDecoder); } catch { /* ignore */ }
        try { if (!audioInput.destroyed) audioInput.destroy(); } catch { /* ignore */ }
        try { opusDecoder.destroy(); } catch { /* ignore */ }
    };

    opusDecoder.on('data', (pcmChunk) => {
        const monoFrame = downmixToMono(pcmChunk);
        ingestMonoFrame(speakerBuffers, speakerStates, memberId, monoFrame);
    });

    audioInput.on('end',   teardown);
    audioInput.on('close', teardown);
    audioInput.on('error', (err) => {
        state.cooldownUntil = Date.now() + cfg.REATTACH_COOLDOWN_MS;
        const { throttledStreamWarning } = require('../audio/voice-activity');
        throttledStreamWarning(
            speakerStates, memberId, 'lastStreamWarnAt',
            'Audio stream error member=%s: %s', memberId, err.message,
        );
        teardown();
    });
    opusDecoder.on('error', (err) => {
        state.cooldownUntil = Date.now() + cfg.REATTACH_COOLDOWN_MS;
        const { throttledStreamWarning } = require('../audio/voice-activity');
        throttledStreamWarning(
            speakerStates, memberId, 'lastDecoderWarnAt',
            'Opus decoder error member=%s: %s', memberId, err.message,
        );
        teardown();
    });

    activeStreams.set(memberId, { audioInput, opusDecoder, teardown });
}

// ─── Buffer drain & transcription ─────────────────────────────────────────────

/**
 * Process one speaker's audio chunk through Deepgram and write to the session.
 */
async function processSpeakerChunk(memberId, monoChunk, speakerBuffers, speakerStates, session, outputChannel, guild, isFinalDrain = false, sttFn = transcribeAudio) {
    const state = resolveSpeakerState(speakerStates, memberId);
    const durationSec = monoChunk.length / cfg.MONO_RATE_BYTES;

    try {
        const wav = encodeAsWav(monoChunk);
        const { transcript, primaryLanguage, languageTag, confidence } = await sttFn(wav);

        if (!transcript || !transcript.trim()) {
            const canRetry = !isFinalDrain &&
                durationSec < cfg.BLANK_RESULT_RETRY_LIMIT_SEC &&
                state.blankResultRetries === 0;

            if (canRetry) {
                state.blankResultRetries += 1;
                log.info(
                    'Empty result member=%s (audio=%ss, lang=%s, confidence=%s) — retaining for retry',
                    memberId, durationSec.toFixed(2), languageTag, confidence ?? 'n/a',
                );
                return;
            }

            drainMemberBuffer(speakerBuffers, memberId, monoChunk.length);
            state.blankResultRetries = 0;
            log.warn(
                'Dropping empty result member=%s (audio=%ss, lang=%s, confidence=%s)',
                memberId, durationSec.toFixed(2), languageTag, confidence ?? 'n/a',
            );
            return;
        }

        drainMemberBuffer(speakerBuffers, memberId, monoChunk.length);
        state.blankResultRetries = 0;

        const guildMember = guild.members.cache.get(memberId);
        const displayName = guildMember?.displayName ?? `User_${memberId}`;

        session.append(displayName, transcript);
        log.info(
            '[%s][lang=%s][confidence=%s] %s',
            displayName,
            languageTag || primaryLanguage || 'unknown',
            confidence ?? 'n/a',
            transcript.slice(0, 120),
        );

        if (outputChannel) {
            const embed = new EmbedBuilder()
                .setDescription(transcript.trim())
                .setColor(0x57F287)
                .setAuthor({
                    name:    displayName,
                    iconURL: guildMember?.displayAvatarURL() ?? undefined,
                })
                .setTimestamp();
            if (session.agentTag) embed.setFooter({ text: session.agentTag });
            await outputChannel.send({ embeds: [embed] });
        }
    } catch (err) {
        log.error('STT failed member=%s: %s', memberId, err.message);
    }
}

/**
 * Drain all speaker buffers that meet the minimum size threshold.
 */
async function flushAllSpeakers(speakerBuffers, speakerStates, session, outputChannel, guild, isFinalDrain, sttFn = transcribeAudio) {
    const minThreshold = isFinalDrain ? cfg.FINAL_MIN_CHUNK_BYTES : cfg.MIN_CHUNK_BYTES;
    const pending = new Map();

    for (const [memberId, buf] of speakerBuffers) {
        if (buf.length < minThreshold) continue;
        pending.set(memberId, buf.slice(0, cfg.MAX_CHUNK_BYTES));
    }

    if (pending.size > 0) {
        log.info('Flushing %d speaker buffer(s) to STT engine…', pending.size);
        await Promise.all(
            Array.from(pending.entries()).map(([mid, chunk]) =>
                processSpeakerChunk(mid, chunk, speakerBuffers, speakerStates, session, outputChannel, guild, isFinalDrain, sttFn),
            ),
        );
    }
}

// ─── Session artifact finalization ────────────────────────────────────────────

async function concludeSessionArtifacts(session, agentId = '') {
    const outputPath = session.conclude();

    try {
        await persistToDocumentStore(session, agentId);
    } catch (err) {
        log.error('MongoDB upload failed for %s: %s', outputPath, err.message);
    }

    try {
        await syncToCloudDrive(session, agentId);
    } catch (err) {
        const message = String(err?.message ?? err);
        if (message.includes('Service Accounts do not have storage quota')) {
            blockUploads(message);
            log.error('Cloud Drive uploads disabled for the rest of this run: %s', message);
            return outputPath;
        }
        log.error('Cloud Drive upload failed for %s: %s', outputPath, err.message);
    }
    return outputPath;
}

module.exports = {
    describeConnectionFailure,
    establishVoiceLink,
    attachSpeakerStream,
    processSpeakerChunk,
    flushAllSpeakers,
    concludeSessionArtifacts,
};
