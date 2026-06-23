'use strict';
/**
 * settings.js — Centralized configuration for DiScribe
 * ======================================================
 * Loads environment variables from .env files, parses them into typed
 * constants, and exports a single configuration surface for all modules.
 */

const fs     = require('fs');
const path   = require('path');
const dotenv = require('dotenv');

// ─── .env resolution ──────────────────────────────────────────────────────────
const WORKING_DIR      = __dirname;
const PACKAGE_ROOT     = path.resolve(WORKING_DIR, '..', '..');
const PROJECT_ROOT     = path.resolve(PACKAGE_ROOT, '..');
const LOCAL_DOT_ENV    = path.join(PACKAGE_ROOT, '.env');
const PARENT_DOT_ENV   = path.join(PROJECT_ROOT, '.env');

dotenv.config({ path: PARENT_DOT_ENV, override: false });
dotenv.config({ path: LOCAL_DOT_ENV,  override: true  });

// ─── Typed env helpers ────────────────────────────────────────────────────────
function readIntEnv(key, fallback, minimum = 0) {
    const raw = process.env[key];
    if (raw === undefined || raw === null || raw === '') return fallback;
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isInteger(parsed) && parsed >= minimum ? parsed : fallback;
}

function readFloatEnv(key, fallback, minimum = 0) {
    const raw = process.env[key];
    if (raw === undefined || raw === null || raw === '') return fallback;
    const parsed = Number.parseFloat(String(raw));
    return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

// ─── Token & API keys ────────────────────────────────────────────────────────
const DISCORD_TOKEN = process.env.DISCORD_BOT_TOKEN ?? process.env.DISCORD_TOKEN;
const SPEECH_API_KEY =
    process.env.DEEPGRAM_API_KEY_DISCORD ??
    process.env.DEEPGRAM_KEY;

// ─── MongoDB ──────────────────────────────────────────────────────────────────
const DOC_STORE_URI        = process.env.MONGO_URI ?? '';
const DOC_STORE_DB         = process.env.MONGO_DB_NAME ?? 'DiScribeDB';
const DOC_STORE_COLLECTION = process.env.MONGO_COLLECTION_TRANSCRIPT ?? 'voice_captures';

// ─── Google Drive ─────────────────────────────────────────────────────────────
const CLOUD_DRIVE_CREDENTIALS_PATH =
    process.env.DISCORD_GDRIVE_SERVICE_ACCOUNT_JSON ??
    process.env.GDRIVE_SERVICE_ACCOUNT_JSON ??
    process.env.GOOGLE_APPLICATION_CREDENTIALS ?? '';

const CLOUD_DRIVE_CREDENTIALS_INLINE =
    process.env.DISCORD_GDRIVE_SERVICE_ACCOUNT_JSON_INLINE ??
    process.env.GDRIVE_SERVICE_ACCOUNT_JSON_INLINE ??
    process.env.GDRIVE_SERVICE_ACCOUNT_JSON_CONTENT ?? '';

const CLOUD_DRIVE_ACCOUNT_EMAIL =
    process.env.DISCORD_GDRIVE_SERVICE_ACCOUNT_EMAIL ??
    process.env.GDRIVE_SERVICE_ACCOUNT_EMAIL ?? '';

const CLOUD_DRIVE_DIAGNOSTIC_KEY =
    process.env.DISCORD_GDRIVE_API_KEY ??
    process.env.GDRIVE_API_KEY ?? '';

const CLOUD_DRIVE_FOLDER_RAW =
    process.env.DISCORD_GDRIVE_FOLDER_ID ??
    process.env.DISCORD_GDRIVE_FOLDER_URL ??
    process.env.GDRIVE_FOLDER_ID ??
    process.env.GDRIVE_FOLDER_URL ?? '';

// ─── Timezone ─────────────────────────────────────────────────────────────────
const DISPLAY_TIMEZONE = process.env.TIMEZONE ?? 'UTC';

// ─── HTTP health server ───────────────────────────────────────────────────────
const STATUS_SERVER_HOST = process.env.DISCORD_BOT_HOST ?? '0.0.0.0';
const STATUS_SERVER_PORT = (() => {
    const raw = process.env.PORT ?? process.env.DISCORD_BOT_PORT ?? '5001';
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 5001;
})();

// ─── Audio constants ──────────────────────────────────────────────────────────
// Discord delivers decoded 48 kHz stereo int16 LE PCM from each user's Opus stream.
const PCM_SAMPLE_RATE       = 48_000;
const PCM_SAMPLE_WIDTH      = 2;                                         // bytes per sample (int16)
const PCM_INPUT_CHANNELS    = 2;                                         // stereo input from Discord
const MONO_RATE_BYTES       = PCM_SAMPLE_RATE * PCM_SAMPLE_WIDTH;        // 96 000 B/s

// ─── Speech recognition model ─────────────────────────────────────────────────
const RECOGNITION_MODEL    = process.env.DISCORD_BOT_DEEPGRAM_MODEL ?? 'nova-3';
const RECOGNITION_LANGUAGE = process.env.DISCORD_BOT_LANGUAGE ?? 'multi';

// ─── Buffering & flush tuning ─────────────────────────────────────────────────
const PERIODIC_FLUSH_SEC       = readFloatEnv('DISCORD_BOT_FLUSH_INTERVAL_SEC', 30, 5);
const MIN_CHUNK_BYTES          = Math.floor(MONO_RATE_BYTES * readFloatEnv('DISCORD_BOT_MIN_AUDIO_SEC', 4.0, 0.25));
const FINAL_MIN_CHUNK_BYTES    = Math.floor(MONO_RATE_BYTES * readFloatEnv('DISCORD_BOT_FINAL_MIN_AUDIO_SEC', 2.0, 0.1));
const MAX_CHUNK_BYTES          = Math.floor(MONO_RATE_BYTES * readFloatEnv('DISCORD_BOT_MAX_CHUNK_SEC', 55, 5));
const MAX_SPEAKER_BUFFER_BYTES = Math.floor(MONO_RATE_BYTES * readFloatEnv('DISCORD_BOT_MAX_USER_BUFFER_SEC', 120, 10));

// ─── VAD parameters ───────────────────────────────────────────────────────────
const VAD_ENERGY_FLOOR       = readFloatEnv('DISCORD_BOT_VAD_RMS_THRESHOLD', 55, 1);
const VAD_LEADING_FRAMES     = readIntEnv('DISCORD_BOT_VAD_PREROLL_FRAMES', 8, 0);
const VAD_TRAILING_FRAMES    = readIntEnv('DISCORD_BOT_VAD_HANGOVER_FRAMES', 12, 0);

// ─── Connection tuning ───────────────────────────────────────────────────────
const SILENCE_TIMEOUT_MS          = readIntEnv('DISCORD_BOT_RECEIVE_AFTER_SILENCE_MS', 1000, 50);
const VOICE_CONNECT_DEADLINE_MS   = readIntEnv('DISCORD_BOT_CONNECT_TIMEOUT_MS', 35_000, 5_000);
const REATTACH_COOLDOWN_MS        = readIntEnv('DISCORD_BOT_RESUBSCRIBE_COOLDOWN_MS', 2_000, 0);
const BLANK_RESULT_RETRY_LIMIT_SEC = 6;
const STREAM_WARN_COOLDOWN_MS     = 30_000;

// ─── Directories ──────────────────────────────────────────────────────────────
const LOGS_OUTPUT_DIR = path.join(PROJECT_ROOT, 'logs');
fs.mkdirSync(LOGS_OUTPUT_DIR, { recursive: true });

let captureOutputDir = path.join(PROJECT_ROOT, 'transcriptions');
fs.mkdirSync(captureOutputDir, { recursive: true });

// ─── Exports ──────────────────────────────────────────────────────────────────
module.exports = {
    // Paths
    PACKAGE_ROOT,
    PROJECT_ROOT,
    LOCAL_DOT_ENV,
    PARENT_DOT_ENV,
    LOGS_OUTPUT_DIR,
    get CAPTURE_OUTPUT_DIR() { return captureOutputDir; },
    set CAPTURE_OUTPUT_DIR(v) { captureOutputDir = v; },

    // Env helpers
    readIntEnv,
    readFloatEnv,

    // Tokens & API keys
    DISCORD_TOKEN,
    SPEECH_API_KEY,

    // MongoDB
    DOC_STORE_URI,
    DOC_STORE_DB,
    DOC_STORE_COLLECTION,

    // Google Drive
    CLOUD_DRIVE_CREDENTIALS_PATH,
    CLOUD_DRIVE_CREDENTIALS_INLINE,
    CLOUD_DRIVE_ACCOUNT_EMAIL,
    CLOUD_DRIVE_DIAGNOSTIC_KEY,
    CLOUD_DRIVE_FOLDER_RAW,

    // Timezone
    DISPLAY_TIMEZONE,

    // HTTP
    STATUS_SERVER_HOST,
    STATUS_SERVER_PORT,

    // Audio
    PCM_SAMPLE_RATE,
    PCM_SAMPLE_WIDTH,
    PCM_INPUT_CHANNELS,
    MONO_RATE_BYTES,

    // Speech model
    RECOGNITION_MODEL,
    RECOGNITION_LANGUAGE,

    // Buffering
    PERIODIC_FLUSH_SEC,
    MIN_CHUNK_BYTES,
    FINAL_MIN_CHUNK_BYTES,
    MAX_CHUNK_BYTES,
    MAX_SPEAKER_BUFFER_BYTES,

    // VAD
    VAD_ENERGY_FLOOR,
    VAD_LEADING_FRAMES,
    VAD_TRAILING_FRAMES,

    // Connection
    SILENCE_TIMEOUT_MS,
    VOICE_CONNECT_DEADLINE_MS,
    REATTACH_COOLDOWN_MS,
    BLANK_RESULT_RETRY_LIMIT_SEC,
    STREAM_WARN_COOLDOWN_MS,
};
