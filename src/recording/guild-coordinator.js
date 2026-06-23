'use strict';
/**
 * guild-coordinator.js — Reconciles which voice channel to record per guild
 * ===========================================================================
 * Tracks active captures, determines the "best" channel to record in,
 * handles channel switches, and manages the guild-level recording state.
 */

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { getVoiceConnection } = require('@discordjs/voice');
const cfg = require('../core/settings');
const { log } = require('../core/log-writer');
const { CaptureSession, formatDateTag, composeDailyKey } = require('./capture-session');
const { establishVoiceLink, attachSpeakerStream, flushAllSpeakers, concludeSessionArtifacts } = require('./channel-recorder');

// ─── Permission checking ─────────────────────────────────────────────────────

const REQUIRED_VOICE_PERMISSIONS = [
    { flag: PermissionFlagsBits.ViewChannel, label: 'ViewChannel' },
    { flag: PermissionFlagsBits.Connect,     label: 'Connect' },
    { flag: PermissionFlagsBits.Speak,       label: 'Speak' },
];

function findMissingPermissions(voiceChannel, botMember) {
    const perms = voiceChannel.permissionsFor(botMember);
    return REQUIRED_VOICE_PERMISSIONS.filter(({ flag }) => !perms?.has(flag));
}

// ─── Channel analysis ─────────────────────────────────────────────────────────

function countHumanMembers(channel) {
    return channel.members.filter(m => !m.user.bot).size;
}

function findMostPopulatedChannel(guild, currentChannelId = null) {
    const ranked = guild.channels.cache
        .filter(ch => ch.type === ChannelType.GuildVoice)
        .map(channel => ({ channel, occupancy: countHumanMembers(channel) }))
        .filter(entry => entry.occupancy > 0)
        .sort((a, b) => {
            if (b.occupancy !== a.occupancy) return b.occupancy - a.occupancy;
            if (currentChannelId && a.channel.id === currentChannelId) return -1;
            if (currentChannelId && b.channel.id === currentChannelId) return 1;
            return a.channel.id.localeCompare(b.channel.id);
        });

    return ranked[0]?.channel ?? null;
}

// ─── Session lookup helpers ───────────────────────────────────────────────────

function buildRuntimeKey(guildId, channelId) {
    return `${guildId}::${channelId}`;
}

function findActiveCaptureForChannel(liveCaptures, channel) {
    return liveCaptures.get(buildRuntimeKey(channel.guild.id, channel.id));
}

function findGuildCaptures(liveCaptures, guildId) {
    const results = [];
    for (const info of liveCaptures.values()) {
        if (String(info.voiceChannel.guild.id) === String(guildId)) results.push(info);
    }
    return results;
}

function findFirstGuildCapture(liveCaptures, guildId) {
    return findGuildCaptures(liveCaptures, guildId)[0] ?? null;
}

function locateOrCreateDailyCapture(dailyCaptures, guildId, channelLabel, agentTag = '') {
    const todayTag = formatDateTag(new Date());
    const key = composeDailyKey(guildId, channelLabel, todayTag);
    const existing = dailyCaptures.get(key);
    if (existing) return existing;

    const outputDir = agentTag
        ? require('path').join(cfg.CAPTURE_OUTPUT_DIR, agentTag)
        : cfg.CAPTURE_OUTPUT_DIR;
    require('fs').mkdirSync(outputDir, { recursive: true });

    const fresh = new CaptureSession(guildId, channelLabel, todayTag, outputDir, agentTag);
    dailyCaptures.set(key, fresh);
    return fresh;
}

function findGuildDailyCaptures(dailyCaptures, guildId) {
    const todayTag = formatDateTag(new Date());
    const results = [];
    for (const [key, session] of dailyCaptures.entries()) {
        if (!key.endsWith(`::${todayTag}`)) continue;
        if (String(session.guildId) !== String(guildId)) continue;
        results.push(session);
    }
    return results;
}

// ─── Channel capture start/stop ───────────────────────────────────────────────

/**
 * Join the voice channel, start audio capture, and begin periodic flushing.
 */
async function beginChannelCapture(voiceChannel, liveCaptures, dailyCaptures, pendingJoins, agentTag = '') {
    const guild = voiceChannel.guild;
    const key = buildRuntimeKey(guild.id, voiceChannel.id);
    if (pendingJoins.has(key) || liveCaptures.has(key)) return;
    pendingJoins.add(key);

    try {
        const botMember = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!botMember) throw new Error('Could not resolve bot member in guild.');

        // Prevent duplicate guild connections (Discord allows one per guild per bot)
        const existingGuildCapture = findFirstGuildCapture(liveCaptures, guild.id);
        if (existingGuildCapture && existingGuildCapture.voiceChannel.id !== voiceChannel.id) {
            log.warn(
                'Skipping #%s in %s because already recording #%s. Discord supports one voice connection per guild per bot.',
                voiceChannel.name, guild.name, existingGuildCapture.voiceChannel.name,
            );
            return false;
        }

        const missingPerms = findMissingPermissions(voiceChannel, botMember);
        if (missingPerms.length > 0) {
            log.warn(
                'Skipping #%s in %s due to missing permissions: %s',
                voiceChannel.name, guild.name,
                missingPerms.map(({ label }) => label).join(', '),
            );
            return false;
        }

        const outputChannel = guild.channels.cache.find(
            ch => ch.name === 'transcriptions' && ch.type === ChannelType.GuildText,
        ) ?? null;

        if (!outputChannel) {
            log.warn('No #transcriptions channel in %s — disk only.', guild.name);
        }

        const voiceLink = await establishVoiceLink(guild, voiceChannel, 2, agentTag || undefined);

        const session        = locateOrCreateDailyCapture(dailyCaptures, guild.id, voiceChannel.name, agentTag);
        const speakerBuffers = new Map();
        const speakerStates  = new Map();
        const activeStreams   = new Map();

        // Subscribe to new speaking events only
        const onSpeakingStart = (memberId) => {
            const member = voiceChannel.members.get(memberId) ?? guild.members.cache.get(memberId);
            if (!member || member.user.bot) return;
            if (member.voice?.channelId !== voiceChannel.id) return;
            attachSpeakerStream(voiceLink.receiver, memberId, speakerBuffers, speakerStates, activeStreams);
        };

        voiceLink.receiver.speaking.on('start', onSpeakingStart);

        // Periodic flush timer
        const flushTimerId = setInterval(async () => {
            try {
                await flushAllSpeakers(speakerBuffers, speakerStates, session, outputChannel, guild, false);
            } catch (err) {
                log.error('Periodic flush error: %s', err.message);
            }
        }, cfg.PERIODIC_FLUSH_SEC * 1_000);

        liveCaptures.set(key, {
            voiceLink,
            voiceChannel,
            session,
            outputChannel,
            flushTimerId,
            speakerBuffers,
            speakerStates,
            activeStreams,
            onSpeakingStart,
        });

        const prefix = agentTag ? `[${agentTag}] ` : '';
        log.info('%s▶ Recording started – #%s (%s)', prefix, voiceChannel.name, guild.name);

        if (outputChannel) {
            await outputChannel.send(
                `🔴 **${prefix}Recording started** in **#${voiceChannel.name}**\n` +
                `Daily capture \`${session.dateTag}\` — transcriptions appear every ${cfg.PERIODIC_FLUSH_SEC}s.`,
            );
        }
        return true;
    } catch (err) {
        const { describeConnectionFailure } = require('./channel-recorder');
        log.error(
            'Failed to join %s in %s: %s',
            voiceChannel.name, guild.name,
            describeConnectionFailure(err),
        );
        return false;
    } finally {
        pendingJoins.delete(key);
    }
}

/**
 * Stop recording, flush remaining audio, finalize logs, and disconnect.
 */
async function haltChannelCapture(voiceChannel, liveCaptures, agentTag = '') {
    const key = buildRuntimeKey(voiceChannel.guild.id, voiceChannel.id);
    const info = liveCaptures.get(key);
    if (!info) return;
    liveCaptures.delete(key);

    const {
        voiceLink, session, outputChannel, flushTimerId,
        speakerBuffers, speakerStates, activeStreams, onSpeakingStart,
    } = info;
    const guild = voiceChannel.guild;

    clearInterval(flushTimerId);
    voiceLink.receiver.speaking.off('start', onSpeakingStart);

    for (const { teardown } of activeStreams.values()) {
        try { teardown(); } catch { /* ignore */ }
    }
    activeStreams.clear();
    speakerStates.clear();

    // Final drain with lower threshold
    try {
        await flushAllSpeakers(speakerBuffers, speakerStates, session, outputChannel, guild, true);
    } catch (err) {
        log.error('Final drain error: %s', err.message);
    }

    try { voiceLink.destroy(); } catch { /* ignore */ }

    const prefix = agentTag ? `[${agentTag}] ` : '';
    log.info('%s⏸ Recording paused for %s (daily capture %s remains open)', prefix, guild.name, session.dateTag);

    if (!outputChannel) return;
    await outputChannel.send(
        `⏸ **${prefix}Recording paused** in **#${session.channelLabel}**.\n` +
        `Daily capture \`${session.dateTag}\` is still open and will continue on next join.`,
    );
}

/**
 * Stop all active recordings in a guild.
 */
async function haltAllGuildCaptures(guild, liveCaptures, agentTag = '') {
    const captures = findGuildCaptures(liveCaptures, guild.id);
    for (const info of captures) {
        await haltChannelCapture(info.voiceChannel, liveCaptures, agentTag);
    }
}

// ─── Guild reconciliation ─────────────────────────────────────────────────────

/**
 * Determine the best channel to record in for a guild and take action.
 * Handles auto-join, auto-leave, and channel switching.
 */
async function coordinateGuildCapture(guild, liveCaptures, dailyCaptures, pendingJoins, coordinatingGuilds, pendingReconciles, agentTag = '') {
    const guildId = String(guild.id);
    if (coordinatingGuilds.has(guildId)) {
        pendingReconciles.add(guildId);
        return;
    }

    coordinatingGuilds.add(guildId);
    try {
        do {
            pendingReconciles.delete(guildId);

            // Wait for voice state cache to settle
            await new Promise(resolve => setTimeout(resolve, 1000));

            const active = findFirstGuildCapture(liveCaptures, guild.id);
            const preferred = findMostPopulatedChannel(guild, active?.voiceChannel.id ?? null);

            if (!preferred) {
                if (active) {
                    await haltAllGuildCaptures(guild, liveCaptures, agentTag);
                } else {
                    const staleLink = getVoiceConnection(guild.id);
                    if (staleLink) {
                        try { staleLink.destroy(); } catch { /* ignore */ }
                    }
                    for (const key of pendingJoins) {
                        if (key.startsWith(`${guild.id}::`)) pendingJoins.delete(key);
                    }
                }
                continue;
            }

            if (!active) {
                await beginChannelCapture(preferred, liveCaptures, dailyCaptures, pendingJoins, agentTag);
                continue;
            }

            if (active.voiceChannel.id === preferred.id) continue;

            log.info(
                'Switching recording in %s from #%s (%d members) to #%s (%d members)',
                guild.name,
                active.voiceChannel.name, countHumanMembers(active.voiceChannel),
                preferred.name, countHumanMembers(preferred),
            );

            await haltChannelCapture(active.voiceChannel, liveCaptures, agentTag);
            await beginChannelCapture(preferred, liveCaptures, dailyCaptures, pendingJoins, agentTag);
        } while (pendingReconciles.has(guildId));
    } finally {
        coordinatingGuilds.delete(guildId);
    }
}

/**
 * Finalize all daily captures: drain active buffers, disconnect, and upload.
 */
async function concludeAllDailyCaptures(liveCaptures, dailyCaptures, agentTag = '') {
    const sessions = Array.from(dailyCaptures.values());
    if (sessions.length === 0) return;

    // Tear down all active captures first
    for (const info of liveCaptures.values()) {
        clearInterval(info.flushTimerId);
        info.voiceLink.receiver.speaking.off('start', info.onSpeakingStart);
        for (const { teardown } of info.activeStreams.values()) {
            try { teardown(); } catch { /* ignore */ }
        }
        info.activeStreams.clear();
        info.speakerStates.clear();

        try {
            await flushAllSpeakers(info.speakerBuffers, info.speakerStates, info.session, info.outputChannel, info.voiceChannel.guild, true);
        } catch (err) {
            log.error('Final daily drain error: %s', err.message);
        }
        try { info.voiceLink.destroy(); } catch { /* ignore */ }
    }
    liveCaptures.clear();

    // Finalize and upload all sessions
    for (const session of sessions) {
        const outputPath = await concludeSessionArtifacts(session, agentTag);
        log.info('🗓 Daily capture concluded → %s', outputPath);
    }
    dailyCaptures.clear();
}

module.exports = {
    // Permissions
    findMissingPermissions,

    // Channel analysis
    countHumanMembers,
    findMostPopulatedChannel,

    // Session lookup
    buildRuntimeKey,
    findActiveCaptureForChannel,
    findGuildCaptures,
    findFirstGuildCapture,
    locateOrCreateDailyCapture,
    findGuildDailyCaptures,

    // Lifecycle
    beginChannelCapture,
    haltChannelCapture,
    haltAllGuildCaptures,
    coordinateGuildCapture,
    concludeAllDailyCaptures,
};
