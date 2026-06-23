'use strict';
/**
 * capture-session.js — Daily transcript session manager
 * =======================================================
 * Manages one recording session's on-disk .txt and .json logs.
 * Files are written incrementally so a crash loses no captured data.
 * Supports restart recovery by reading existing JSON state.
 */

const fs   = require('fs');
const path = require('path');
const cfg  = require('../core/settings');
const { log } = require('../core/log-writer');

// ─── Date & string utilities ──────────────────────────────────────────────────

function padTwo(n) { return String(n).padStart(2, '0'); }

function localDateParts(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: cfg.DISPLAY_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    }).formatToParts(date);

    const pick = (type) => parts.find(p => p.type === type)?.value ?? '00';
    return {
        year: pick('year'),
        month: pick('month'),
        day: pick('day'),
        hour: Number(pick('hour')),
        minute: Number(pick('minute')),
        second: Number(pick('second')),
    };
}

function formatDateTag(d = new Date()) {
    const p = localDateParts(d);
    return `${p.year}-${p.month}-${p.day}`;
}

function formatFullTimestamp(d) {
    return `${d.getFullYear()}-${padTwo(d.getMonth() + 1)}-${padTwo(d.getDate())} ` +
           `${padTwo(d.getHours())}:${padTwo(d.getMinutes())}:${padTwo(d.getSeconds())}`;
}

function formatClockTime(d) {
    return `${padTwo(d.getHours())}:${padTwo(d.getMinutes())}:${padTwo(d.getSeconds())}`;
}

function sanitizeLabel(name) {
    return String(name).replace(/[^a-zA-Z0-9\-_]/g, '_');
}

function composeDailyKey(guildId, channelLabel, dateTag = formatDateTag()) {
    return `${guildId}::${sanitizeLabel(channelLabel)}::${dateTag}`;
}

// ─── CaptureSession class ─────────────────────────────────────────────────────

/**
 * Manages one daily transcript for a guild + channel combination.
 * Writes .txt (human-readable) and .json (structured) files incrementally.
 */
class CaptureSession {
    /**
     * @param {string|number} guildId
     * @param {string} channelLabel
     * @param {string} [dateTag] — Override date identifier (used in tests)
     * @param {string} [outputDir] — Override output directory (used in tests)
     * @param {string} [agentTag] — Optional bot identifier for multi-bot mode
     */
    constructor(guildId, channelLabel, dateTag = formatDateTag(), outputDir = cfg.CAPTURE_OUTPUT_DIR, agentTag = '') {
        this.guildId      = guildId;
        this.channelLabel = channelLabel;
        this.beganAt      = new Date();
        this.dateTag      = dateTag;
        this.concludedAt  = null;
        this.agentTag     = agentTag;
        /** @type {{ timestamp: string, speaker: string, text: string }[]} */
        this.segments     = [];

        const safeChannel = sanitizeLabel(channelLabel);
        this.textFilePath = path.join(outputDir, `${this.dateTag}_${guildId}_${safeChannel}.txt`);
        this.dataFilePath = path.join(outputDir, `${this.dateTag}_${guildId}_${safeChannel}.json`);

        // Restore prior state if restarting mid-day
        if (fs.existsSync(this.dataFilePath)) {
            try {
                const prior = JSON.parse(fs.readFileSync(this.dataFilePath, 'utf8'));
                if (Array.isArray(prior.entries)) this.segments = prior.entries;
                if (prior.started_at) {
                    const restored = new Date(prior.started_at);
                    if (!Number.isNaN(restored.getTime())) {
                        this.beganAt = restored;
                    }
                }
            } catch (err) {
                log.warn('Could not restore segments from %s: %s', this.dataFilePath, err.message);
            }
        }

        // Create or append to the text file
        if (!fs.existsSync(this.textFilePath)) {
            const header = agentTag ? `=== ${agentTag} Daily Capture ===` : '=== DiScribe Daily Capture ===';
            fs.writeFileSync(
                this.textFilePath,
                `${header}\n` +
                (agentTag ? `Agent   : ${agentTag}\n` : '') +
                `Channel : ${channelLabel}\n` +
                `Guild   : ${guildId}\n` +
                `Date    : ${this.dateTag} (${cfg.DISPLAY_TIMEZONE})\n` +
                `Started : ${formatFullTimestamp(this.beganAt)}\n` +
                `STT     : Deepgram ${cfg.RECOGNITION_MODEL} (${cfg.RECOGNITION_LANGUAGE})\n` +
                '='.repeat(44) + '\n\n',
                'utf8',
            );
            log.info('%sDaily capture created → %s', agentTag ? `[${agentTag}] ` : '', this.textFilePath);
        } else {
            fs.appendFileSync(
                this.textFilePath,
                `\n[${formatClockTime(new Date())}] --- Bot resumed; appending to existing daily capture ---\n`,
                'utf8',
            );
            log.info('%sDaily capture resumed → %s', agentTag ? `[${agentTag}] ` : '', this.textFilePath);
        }
        this.saveProgress();
    }

    /**
     * Append a transcript segment (in-memory + .txt file).
     * @param {string} speaker
     * @param {string} text
     */
    append(speaker, text) {
        const now     = new Date();
        const trimmed = text.trim();
        this.segments.push({ timestamp: now.toISOString(), speaker, text: trimmed });
        fs.appendFileSync(this.textFilePath, `[${formatClockTime(now)}] ${speaker}: ${trimmed}\n`, 'utf8');
        this.saveProgress();
    }

    /**
     * Persist the current in-progress state to the JSON file.
     * @param {{ endedAt?: Date|null, concluded?: boolean, elapsedSec?: number|null }} [options]
     */
    saveProgress({ endedAt = null, concluded = false, elapsedSec = null } = {}) {
        const effectiveEnd = endedAt ?? null;
        const effectiveElapsed = elapsedSec ?? Math.max(
            0,
            Math.floor(((effectiveEnd ?? new Date()) - this.beganAt) / 1000),
        );

        fs.writeFileSync(
            this.dataFilePath,
            JSON.stringify({
                agent_id:         this.agentTag || undefined,
                session_id:       this.dateTag,
                guild_id:         String(this.guildId),
                channel:          this.channelLabel,
                started_at:       this.beganAt.toISOString(),
                ended_at:         effectiveEnd ? effectiveEnd.toISOString() : null,
                duration_seconds: effectiveElapsed,
                finalized:        concluded,
                updated_at:       new Date().toISOString(),
                entries:          this.segments,
            }, null, 2),
            'utf8',
        );
    }

    /**
     * Write session footer to .txt and mark the .json as finalized.
     * @returns {string} path to the .txt file
     */
    conclude() {
        if (this.concludedAt) return this.textFilePath;
        const endTime = new Date();
        this.concludedAt = endTime;
        const totalSec = Math.floor((endTime - this.beganAt) / 1000);
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        const uniqueSpeakers = new Set(this.segments.map(e => e.speaker));

        fs.appendFileSync(
            this.textFilePath,
            `\n${'='.repeat(44)}\n` +
            `Ended    : ${formatFullTimestamp(endTime)}\n` +
            `Duration : ${padTwo(h)}h ${padTwo(m)}m ${padTwo(s)}s\n` +
            `Speakers : ${uniqueSpeakers.size}\n` +
            `Segments : ${this.segments.length}\n`,
            'utf8',
        );

        this.saveProgress({ endedAt: endTime, concluded: true, elapsedSec: totalSec });
        log.info('%sCapture concluded → %s', this.agentTag ? `[${this.agentTag}] ` : '', this.textFilePath);
        return this.textFilePath;
    }
}

// ─── Exports ──────────────────────────────────────────────────────────────────
module.exports = {
    padTwo,
    localDateParts,
    formatDateTag,
    formatFullTimestamp,
    formatClockTime,
    sanitizeLabel,
    composeDailyKey,
    CaptureSession,
};
