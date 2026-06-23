'use strict';
/**
 * cloud-drive.js — Google Drive upload/upsert integration
 * =========================================================
 * Handles service-account credential resolution, folder ID parsing,
 * and file upload/update to a shared Google Drive folder.
 */

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { google } = require('googleapis');
const cfg = require('../core/settings');
const { log } = require('../core/log-writer');

// ─── Folder ID extraction ─────────────────────────────────────────────────────

/**
 * Extract a Google Drive folder ID from either a raw ID string or a full URL.
 * @param {string} rawInput
 * @returns {string} folder ID or empty string
 */
function extractDriveFolderId(rawInput) {
    const trimmed = String(rawInput ?? '').trim();
    if (!trimmed) return '';

    const idPattern = /^[a-zA-Z0-9_-]{10,}$/;
    if (idPattern.test(trimmed) && !trimmed.includes('/')) return trimmed;

    try {
        const parsed = new URL(trimmed);
        const fromPath = parsed.pathname.match(/\/folders\/([a-zA-Z0-9_-]{10,})/i)?.[1];
        if (fromPath) return fromPath;
        const fromQuery = parsed.searchParams.get('id');
        if (fromQuery && idPattern.test(fromQuery)) return fromQuery;
    } catch {
        return '';
    }

    return '';
}

// ─── Credential resolution ────────────────────────────────────────────────────

function normalizePrivateKey(credentials) {
    if (!credentials || typeof credentials !== 'object') return null;
    if (typeof credentials.private_key === 'string') {
        credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
    }
    return credentials;
}

function tryParseJson(raw, label) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    try {
        return normalizePrivateKey(JSON.parse(text));
    } catch (err) {
        log.warn('Cloud Drive %s JSON is invalid: %s', label, err.message);
        return null;
    }
}

function scanEnvFileForServiceAccount(envPath) {
    if (!envPath || !fs.existsSync(envPath)) return null;
    try {
        const envText = fs.readFileSync(envPath, 'utf8');
        const match = envText.match(/\{[\s\S]*?"type"\s*:\s*"service_account"[\s\S]*?\}/m);
        return match ? tryParseJson(match[0], `raw block in ${envPath}`) : null;
    } catch (err) {
        log.warn('Failed reading %s for cloud drive JSON: %s', envPath, err.message);
        return null;
    }
}

/**
 * Resolve Google Drive service-account credentials from multiple sources.
 * Priority: inline env → file path → raw block in parent .env → raw block in local .env.
 * @returns {object|null}
 */
function resolveCloudCredentials() {
    // 1. Inline JSON in environment variable
    const fromInline = tryParseJson(cfg.CLOUD_DRIVE_CREDENTIALS_INLINE, 'inline');
    if (fromInline) return fromInline;

    // 2. File path to credentials JSON
    const credPath = String(cfg.CLOUD_DRIVE_CREDENTIALS_PATH ?? '').trim();
    if (credPath && fs.existsSync(credPath)) {
        try {
            return normalizePrivateKey(JSON.parse(fs.readFileSync(credPath, 'utf8')));
        } catch (err) {
            log.warn('Cloud Drive credentials file is invalid: %s', err.message);
            return null;
        }
    }

    if (credPath) {
        log.warn('Cloud Drive credentials file not found at path: %s', credPath);
    }

    // 3. Raw JSON block embedded in .env files
    const fromParent = scanEnvFileForServiceAccount(cfg.PARENT_DOT_ENV);
    if (fromParent) return fromParent;

    const fromLocal = scanEnvFileForServiceAccount(cfg.LOCAL_DOT_ENV);
    if (fromLocal) return fromLocal;

    return null;
}

function isValidServiceAccount(credentials) {
    if (!credentials || typeof credentials !== 'object') return false;
    return Boolean(credentials.client_email && credentials.private_key);
}

// ─── Client initialization ───────────────────────────────────────────────────

const CLOUD_FOLDER_ID = extractDriveFolderId(cfg.CLOUD_DRIVE_FOLDER_RAW);
let cloudDriveClient = null;
let uploadsBlockedReason = null;

const resolvedCredentials = resolveCloudCredentials();
if (isValidServiceAccount(resolvedCredentials)) {
    try {
        const auth = new google.auth.GoogleAuth({
            credentials: resolvedCredentials,
            scopes: ['https://www.googleapis.com/auth/drive.file'],
        });
        cloudDriveClient = google.drive({ version: 'v3', auth });
    } catch (err) {
        log.warn('Cloud Drive disabled (credential init failed): %s', err.message);
    }
}

// ─── File operations ──────────────────────────────────────────────────────────

/**
 * Upload or update a file in the configured Google Drive folder.
 * If a file with the same name already exists, it is updated in-place.
 * @param {string} fileName
 * @param {string} mimeType
 * @param {Buffer} fileContent
 */
async function upsertCloudFile(fileName, mimeType, fileContent) {
    if (!cloudDriveClient || !CLOUD_FOLDER_ID) return;

    const query = [
        `'${CLOUD_FOLDER_ID}' in parents`,
        `name = '${fileName.replace(/'/g, "\\'")}'`,
        'trashed = false',
    ].join(' and ');

    const existing = await cloudDriveClient.files.list({
        q: query,
        fields: 'files(id,name)',
        pageSize: 1,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
    });

    const media = {
        mimeType,
        body: Readable.from(fileContent),
    };

    const existingId = existing.data.files?.[0]?.id;
    if (existingId) {
        await cloudDriveClient.files.update({
            fileId: existingId,
            media,
            supportsAllDrives: true,
        });
    } else {
        await cloudDriveClient.files.create({
            requestBody: {
                name: fileName,
                parents: [CLOUD_FOLDER_ID],
            },
            media,
            fields: 'id,name',
            supportsAllDrives: true,
        });
    }
}

/**
 * Upload a finalized capture session's .txt and .json files to Google Drive.
 * @param {import('../recording/capture-session')} session
 * @param {string} [filePrefix] — Optional prefix for filenames (e.g. agentId in fleet mode)
 */
async function syncToCloudDrive(session, filePrefix = '') {
    if (!cloudDriveClient || !CLOUD_FOLDER_ID || uploadsBlockedReason) return;

    const prefix = filePrefix ? `${filePrefix}_` : '';
    const txtName  = `${prefix}${path.basename(session.textFilePath)}`;
    const dataName = `${prefix}${path.basename(session.dataFilePath)}`;

    await upsertCloudFile(txtName,  'text/plain',        fs.readFileSync(session.textFilePath));
    await upsertCloudFile(dataName, 'application/json',  fs.readFileSync(session.dataFilePath));
    log.info('Uploaded to Cloud Drive folder=%s file=%s', CLOUD_FOLDER_ID, txtName);
}

/**
 * Report the current cloud drive configuration status.
 */
function reportCloudDriveStatus() {
    if (cloudDriveClient && CLOUD_FOLDER_ID) {
        log.info('Cloud Drive upload ENABLED (folder=%s)', CLOUD_FOLDER_ID);
    } else if (cloudDriveClient && !CLOUD_FOLDER_ID) {
        log.warn('Cloud Drive client loaded but folder ID is missing; uploads are disabled.');
    } else if (cfg.CLOUD_DRIVE_DIAGNOSTIC_KEY || cfg.CLOUD_DRIVE_ACCOUNT_EMAIL) {
        log.warn('Cloud Drive upload DISABLED (API key/email alone are insufficient for uploads).');
        log.warn(
            'Provide a full service-account JSON (path or inline) that includes private_key + client_email, and share folder access with %s.',
            cfg.CLOUD_DRIVE_ACCOUNT_EMAIL || '<service-account-email>',
        );
    } else if (cfg.CLOUD_DRIVE_FOLDER_RAW && !CLOUD_FOLDER_ID) {
        log.warn('Cloud Drive upload DISABLED (folder input could not be parsed): %s', cfg.CLOUD_DRIVE_FOLDER_RAW);
    } else {
        log.warn('Cloud Drive upload DISABLED (missing/invalid service account JSON or folder id).');
    }
}

/**
 * Mark uploads as blocked for the remainder of this process lifetime.
 * Used when Google Drive returns quota/storage errors.
 * @param {string} reason
 */
function blockUploads(reason) {
    uploadsBlockedReason = reason;
}

function isUploadBlocked() {
    return uploadsBlockedReason;
}

module.exports = {
    extractDriveFolderId,
    resolveCloudCredentials,
    isValidServiceAccount,
    upsertCloudFile,
    syncToCloudDrive,
    reportCloudDriveStatus,
    blockUploads,
    isUploadBlocked,
    CLOUD_FOLDER_ID,
    cloudDriveClient,
};
