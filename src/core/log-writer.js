'use strict';
/**
 * log-writer.js — File + console logging & process lock management
 * =================================================================
 * Provides a unified logger that writes to both stdout and a log file.
 * Also manages a filesystem-based process lock to prevent duplicate instances.
 */

const fs   = require('fs');
const path = require('path');
const util = require('util');
const cfg  = require('./settings');

// ─── Log file stream ──────────────────────────────────────────────────────────
const LOG_FILE_PATH  = path.join(cfg.LOGS_OUTPUT_DIR, 'discribe.log');
const LOCK_FILE_PATH = path.join(cfg.LOGS_OUTPUT_DIR, 'discribe.lock');

const outputStream = fs.createWriteStream(LOG_FILE_PATH, { flags: 'a', encoding: 'utf8' });
let lockFileDescriptor = null;

outputStream.on('error', (err) => {
    process.stderr.write(`${new Date().toISOString()} [ERROR] Log stream failure: ${err.message}\n`);
});

// ─── Core write function ──────────────────────────────────────────────────────
function writeLine(severity, ...args) {
    const line = `${new Date().toISOString()} [pid=${process.pid}] [${severity}] ${util.format(...args)}\n`;
    process.stdout.write(line);
    outputStream.write(line);
}

// ─── Public logger interface ──────────────────────────────────────────────────
const log = {
    info:  (...a) => writeLine('INFO',  ...a),
    warn:  (...a) => writeLine('WARN',  ...a),
    error: (...a) => writeLine('ERROR', ...a),
    debug: (...a) => writeLine('DEBUG', ...a),
};

// ─── Process lock ─────────────────────────────────────────────────────────────
function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return !['ESRCH', 'EINVAL'].includes(err?.code ?? '');
    }
}

function claimProcessLock() {
    try {
        lockFileDescriptor = fs.openSync(LOCK_FILE_PATH, 'wx');
        fs.writeFileSync(
            lockFileDescriptor,
            JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }, null, 2),
            'utf8',
        );
        return;
    } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
    }

    // Lock file exists — check if owner is still running
    try {
        const existing = JSON.parse(fs.readFileSync(LOCK_FILE_PATH, 'utf8'));
        const ownerPid = Number.parseInt(String(existing?.pid ?? ''), 10);
        if (isProcessAlive(ownerPid)) {
            throw new Error(
                `Another DiScribe process is already running with pid=${ownerPid}. Stop the old process before starting a new one.`,
            );
        }
    } catch (err) {
        if (err instanceof SyntaxError) {
            log.warn('Lock file was invalid; replacing stale lock at %s.', LOCK_FILE_PATH);
        } else if (!(err instanceof Error && err.message.includes('already running'))) {
            log.warn('Lock file exists but appears stale; replacing %s.', LOCK_FILE_PATH);
        } else {
            throw err;
        }
    }

    try { fs.rmSync(LOCK_FILE_PATH, { force: true }); } catch { /* ignore */ }

    lockFileDescriptor = fs.openSync(LOCK_FILE_PATH, 'wx');
    fs.writeFileSync(
        lockFileDescriptor,
        JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }, null, 2),
        'utf8',
    );
}

function freeProcessLock() {
    if (lockFileDescriptor !== null) {
        try { fs.closeSync(lockFileDescriptor); } catch { /* ignore */ }
        lockFileDescriptor = null;
    }
    try { fs.rmSync(LOCK_FILE_PATH, { force: true }); } catch { /* ignore */ }
}

function closeOutputStream() {
    freeProcessLock();
    if (!outputStream.destroyed) {
        outputStream.end();
    }
}

// ─── Error formatting ─────────────────────────────────────────────────────────
function describeError(err) {
    if (err instanceof Error) return err.stack ?? err.message;
    return util.format(err);
}

// ─── Exports ──────────────────────────────────────────────────────────────────
module.exports = {
    log,
    LOG_FILE_PATH,
    LOCK_FILE_PATH,
    claimProcessLock,
    freeProcessLock,
    closeOutputStream,
    describeError,
};
