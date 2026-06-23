'use strict';
/**
 * voice-activity.js — Per-speaker VAD state machine & audio buffering
 * =====================================================================
 * Manages preroll, hangover, speech detection, and buffer accumulation
 * for each speaking user in a voice channel.
 */

const cfg = require('../core/settings');
const { detectsVoice } = require('./pcm-processing');
const { log } = require('../core/log-writer');

/**
 * Create or retrieve the per-speaker audio state object.
 * @param {Map} speakerStates
 * @param {string} memberId
 * @returns {object}
 */
function resolveSpeakerState(speakerStates, memberId) {
    const existing = speakerStates.get(memberId);
    if (existing) return existing;

    const fresh = {
        speaking: false,
        trailingFramesLeft: 0,
        leadingFrames: [],
        capacityWarned: false,
        cooldownUntil: 0,
        blankResultRetries: 0,
        lastStreamWarnAt: 0,
        lastDecoderWarnAt: 0,
    };
    speakerStates.set(memberId, fresh);
    return fresh;
}

/**
 * Append raw mono PCM chunks to a speaker's buffer, enforcing the cap.
 * @param {Map<string, Buffer>} speakerBuffers
 * @param {Map} speakerStates
 * @param {string} memberId
 * @param {Buffer[]} chunks
 */
function bufferMemberAudio(speakerBuffers, speakerStates, memberId, chunks) {
    if (!chunks || chunks.length === 0) return;

    const previous = speakerBuffers.get(memberId) ?? Buffer.alloc(0);
    let combined = Buffer.concat([previous, ...chunks]);

    if (combined.length > cfg.MAX_SPEAKER_BUFFER_BYTES) {
        combined = combined.slice(combined.length - cfg.MAX_SPEAKER_BUFFER_BYTES);

        const state = resolveSpeakerState(speakerStates, memberId);
        if (!state.capacityWarned) {
            state.capacityWarned = true;
            log.warn(
                'Audio buffer capped for speaker %s at %.1f seconds; older audio was dropped.',
                memberId,
                cfg.MAX_SPEAKER_BUFFER_BYTES / cfg.MONO_RATE_BYTES,
            );
        }
    }

    speakerBuffers.set(memberId, combined);
}

/**
 * Consume (drain) a number of bytes from the front of a speaker's buffer.
 * @param {Map<string, Buffer>} speakerBuffers
 * @param {string} memberId
 * @param {number} byteCount
 * @returns {Buffer} The consumed bytes
 */
function drainMemberBuffer(speakerBuffers, memberId, byteCount) {
    if (byteCount <= 0) return Buffer.alloc(0);

    const current = speakerBuffers.get(memberId) ?? Buffer.alloc(0);
    const consumed = current.slice(0, byteCount);
    const remainder = current.slice(byteCount);

    if (remainder.length > 0) speakerBuffers.set(memberId, remainder);
    else speakerBuffers.delete(memberId);

    return consumed;
}

/**
 * Ingest a single decoded mono PCM frame through the VAD state machine.
 * Speech frames (and their preroll/hangover context) are accumulated
 * into the speaker's buffer; silence frames are discarded or stored as preroll.
 *
 * @param {Map<string, Buffer>} speakerBuffers
 * @param {Map} speakerStates
 * @param {string} memberId
 * @param {Buffer} monoFrame
 */
function ingestMonoFrame(speakerBuffers, speakerStates, memberId, monoFrame) {
    const state = resolveSpeakerState(speakerStates, memberId);
    const voicePresent = detectsVoice(monoFrame);

    // Voice detected — start or continue speech region
    if (voicePresent) {
        const framesToBuffer = state.speaking
            ? [monoFrame]
            : [...state.leadingFrames, monoFrame];

        bufferMemberAudio(speakerBuffers, speakerStates, memberId, framesToBuffer);
        state.leadingFrames = [];
        state.speaking = true;
        state.trailingFramesLeft = cfg.VAD_TRAILING_FRAMES;
        return;
    }

    // In speech region, trailing hangover not yet expired
    if (state.speaking && state.trailingFramesLeft > 0) {
        bufferMemberAudio(speakerBuffers, speakerStates, memberId, [monoFrame]);
        state.trailingFramesLeft -= 1;
        return;
    }

    // Silence region — update preroll ring buffer
    state.speaking = false;
    state.trailingFramesLeft = 0;
    state.leadingFrames.push(monoFrame);
    if (state.leadingFrames.length > cfg.VAD_LEADING_FRAMES) {
        state.leadingFrames.shift();
    }
}

/**
 * Log a stream-related warning with cooldown to prevent log flooding.
 * @param {Map} speakerStates
 * @param {string} memberId
 * @param {string} timestampKey — property name on the state object
 * @param {string} message
 * @param  {...any} args
 */
function throttledStreamWarning(speakerStates, memberId, timestampKey, message, ...args) {
    const state = resolveSpeakerState(speakerStates, memberId);
    const now = Date.now();
    const previous = state[timestampKey] ?? 0;
    if (now - previous < cfg.STREAM_WARN_COOLDOWN_MS) return;
    state[timestampKey] = now;
    log.warn(message, ...args);
}

module.exports = {
    resolveSpeakerState,
    bufferMemberAudio,
    drainMemberBuffer,
    ingestMonoFrame,
    throttledStreamWarning,
};
