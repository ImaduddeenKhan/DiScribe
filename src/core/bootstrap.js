'use strict';
/**
 * bootstrap.js — Single-bot entry point for DiScribe
 * =====================================================
 * Creates one Discord client, installs event handlers, starts recording
 * automatically when users enter voice channels, and exposes a health endpoint.
 *
 * Usage:
 *   node src/core/bootstrap.js
 *
 * .env:
 *   DISCORD_BOT_TOKEN = ...
 *   DEEPGRAM_API_KEY_DISCORD = ...
 */

const cfg = require('./settings');
const { log, claimProcessLock, freeProcessLock, closeOutputStream, describeError, LOG_FILE_PATH } = require('./log-writer');
const { setRuntimeReference, launchStatusServer, stopStatusServer } = require('../health/status-server');
const { reportCloudDriveStatus } = require('../storage/cloud-drive');
const { installCommandHandler } = require('../interaction/prefix-commands');
const {
    coordinateGuildCapture,
    concludeAllDailyCaptures,
} = require('../recording/guild-coordinator');
const { localDateParts } = require('../recording/capture-session');

const {
    Client,
    GatewayIntentBits,
    Events,
} = require('discord.js');

// ─── Runtime state ────────────────────────────────────────────────────────────
const liveCaptures      = new Map();
const dailyCaptures     = new Map();
const pendingJoins      = new Set();
const coordinatingGuilds = new Set();
const pendingReconciles = new Set();

const processHealth = {
    startedAt: new Date().toISOString(),
    ready: false,
    fatalError: null,
    liveCaptures,
    dailyCaptures,
};

// ─── Discord client ───────────────────────────────────────────────────────────
const discordClient = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
    ],
});

// ─── Daily finalization timer ─────────────────────────────────────────────────
let lastDailyFinalizeDate = null;

const dailyTimerId = setInterval(async () => {
    const now = new Date();
    const p = localDateParts(now);
    const dateId = `${p.year}-${p.month}-${p.day}`;

    if (p.hour === 23 && p.minute === 59 && lastDailyFinalizeDate !== dateId) {
        log.info('23:59 reached in %s — concluding all daily captures', cfg.DISPLAY_TIMEZONE);
        await concludeAllDailyCaptures(liveCaptures, dailyCaptures);
        lastDailyFinalizeDate = dateId;
    }

    if (p.hour === 0 && p.minute === 0) {
        lastDailyFinalizeDate = null;
    }
}, 60_000);

if (typeof dailyTimerId.unref === 'function') dailyTimerId.unref();

// ─── Report storage configuration ─────────────────────────────────────────────
function reportStorageConfiguration() {
    log.info(
        'Deepgram config: model=%s language=%s flush=%ss vad_threshold=%s',
        cfg.RECOGNITION_MODEL,
        cfg.RECOGNITION_LANGUAGE,
        cfg.PERIODIC_FLUSH_SEC,
        cfg.VAD_ENERGY_FLOOR,
    );

    if (cfg.DOC_STORE_URI) {
        log.info('MongoDB upload ENABLED (db=%s, collection=%s)', cfg.DOC_STORE_DB, cfg.DOC_STORE_COLLECTION);
    } else {
        log.warn('MongoDB upload DISABLED (missing MONGO_URI).');
    }

    reportCloudDriveStatus();
}

// ─── Shutdown ─────────────────────────────────────────────────────────────────
let terminationPromise = null;

async function gracefulTermination(signal) {
    if (terminationPromise) return terminationPromise;

    terminationPromise = (async () => {
        log.warn('Received %s; shutting down DiScribe.', signal);

        try {
            await concludeAllDailyCaptures(liveCaptures, dailyCaptures);
        } catch (err) {
            log.error('Failed to conclude daily captures during shutdown: %s', describeError(err));
        }

        try { await discordClient.destroy(); } catch (err) {
            log.warn('Client destroy raised during shutdown: %s', describeError(err));
        }

        await stopStatusServer();
        closeOutputStream();
    })();

    return terminationPromise;
}

function registerSignalHandlers() {
    process.on('warning', (warning) => {
        log.warn('Process warning: %s', describeError(warning));
    });

    process.on('unhandledRejection', (reason) => {
        log.error('Unhandled promise rejection: %s', describeError(reason));
    });

    process.on('uncaughtException', async (err) => {
        processHealth.fatalError = err.message;
        log.error('Uncaught exception: %s', describeError(err));
        await gracefulTermination('uncaughtException');
        process.exit(1);
    });

    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, async () => {
            await gracefulTermination(signal);
            process.exit(0);
        });
    }

    process.on('exit', closeOutputStream);
}

// ─── Discord event handlers ──────────────────────────────────────────────────

discordClient.once(Events.ClientReady, async (c) => {
    processHealth.ready = true;
    processHealth.fatalError = null;
    log.info('Logged in as %s (ID: %s)', c.user.tag, c.user.id);
    for (const g of c.guilds.cache.values()) log.info('  Guild: %s', g.name);
    log.info('Bot log file: %s', LOG_FILE_PATH);
    log.info('Transcript directory: %s', cfg.CAPTURE_OUTPUT_DIR);
    reportStorageConfiguration();
    log.info('Ready. Listening for members entering voice channels…');

    // Auto-join occupied channels at startup
    for (const guild of c.guilds.cache.values()) {
        try {
            await coordinateGuildCapture(guild, liveCaptures, dailyCaptures, pendingJoins, coordinatingGuilds, pendingReconciles);
        } catch (err) {
            log.error('Startup scan failed for %s: %s', guild.name, err.message);
        }
    }
});

discordClient.on(Events.Error, (err) => {
    log.error('Discord client error: %s', describeError(err));
});

discordClient.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    const member = newState.member ?? oldState.member;
    if (!member || member.user.bot) return;

    await coordinateGuildCapture(
        member.guild, liveCaptures, dailyCaptures, pendingJoins, coordinatingGuilds, pendingReconciles,
    ).catch(err => log.error('Guild coordination error: %s', err.message));
});

// Install prefix commands
installCommandHandler(discordClient, liveCaptures, dailyCaptures, pendingJoins);

// ─── Entry point ──────────────────────────────────────────────────────────────
if (require.main === module) {
    claimProcessLock();
    setRuntimeReference(processHealth);
    launchStatusServer();
    registerSignalHandlers();

    if (!cfg.DISCORD_TOKEN) {
        const msg = `DISCORD_BOT_TOKEN or DISCORD_TOKEN is not set. Checked env from ${cfg.PARENT_DOT_ENV} and ${cfg.LOCAL_DOT_ENV}`;
        processHealth.fatalError = msg;
        throw new Error(msg);
    }
    if (!cfg.SPEECH_API_KEY) {
        const msg = `DEEPGRAM_API_KEY_DISCORD or DEEPGRAM_KEY is not set. Checked env from ${cfg.PARENT_DOT_ENV} and ${cfg.LOCAL_DOT_ENV}`;
        processHealth.fatalError = msg;
        throw new Error(msg);
    }

    discordClient.login(cfg.DISCORD_TOKEN).catch(err => {
        processHealth.fatalError = err.message;
        log.error('Login failed: %s', describeError(err));
        process.exit(1);
    });
}

// ─── Exports for testing ──────────────────────────────────────────────────────
module.exports = {
    // Audio constants (re-exported for test compatibility)
    PCM_SAMPLE_RATE:       cfg.PCM_SAMPLE_RATE,
    PCM_SAMPLE_WIDTH:      cfg.PCM_SAMPLE_WIDTH,
    PCM_INPUT_CHANNELS:    cfg.PCM_INPUT_CHANNELS,
    MONO_RATE_BYTES:       cfg.MONO_RATE_BYTES,
    PERIODIC_FLUSH_SEC:    cfg.PERIODIC_FLUSH_SEC,
    MIN_CHUNK_BYTES:       cfg.MIN_CHUNK_BYTES,
    FINAL_MIN_CHUNK_BYTES: cfg.FINAL_MIN_CHUNK_BYTES,
    MAX_CHUNK_BYTES:       cfg.MAX_CHUNK_BYTES,
    VAD_ENERGY_FLOOR:      cfg.VAD_ENERGY_FLOOR,

    // Re-export core functions
    downmixToMono:            require('../audio/pcm-processing').downmixToMono,
    detectsVoice:             require('../audio/pcm-processing').detectsVoice,
    encodeAsWav:              require('../audio/pcm-processing').encodeAsWav,
    extractRecognitionResult: require('../speech/recognition-client').extractRecognitionResult,
    resolveSpeakerState:      require('../audio/voice-activity').resolveSpeakerState,
    drainMemberBuffer:        require('../audio/voice-activity').drainMemberBuffer,
    flushAllSpeakers:         require('../recording/channel-recorder').flushAllSpeakers,
    processSpeakerChunk:      require('../recording/channel-recorder').processSpeakerChunk,
    CaptureSession:           require('../recording/capture-session').CaptureSession,
    locateOrCreateDailyCapture: require('../recording/guild-coordinator').locateOrCreateDailyCapture,
    findGuildDailyCaptures:     require('../recording/guild-coordinator').findGuildDailyCaptures,
    concludeAllDailyCaptures:   require('../recording/guild-coordinator').concludeAllDailyCaptures,

    get liveCaptures()  { return liveCaptures; },
    get dailyCaptures() { return dailyCaptures; },
    get CAPTURE_OUTPUT_DIR() { return cfg.CAPTURE_OUTPUT_DIR; },
    set CAPTURE_OUTPUT_DIR(v) { cfg.CAPTURE_OUTPUT_DIR = v; },

    // Lifecycle
    shutdownForTests() {
        clearInterval(dailyTimerId);
        try { discordClient.destroy(); } catch { /* ignore */ }
        try { closeOutputStream(); } catch { /* ignore */ }
    },
};
