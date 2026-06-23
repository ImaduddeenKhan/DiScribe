'use strict';
/**
 * document-store.js — MongoDB persistence for transcription sessions
 * ====================================================================
 * Lazy-connects to MongoDB Atlas (or any MongoDB instance) and upserts
 * finalized capture sessions with full text + structured JSON data.
 */

const fs   = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');
const cfg = require('../core/settings');
const { log } = require('../core/log-writer');

let storeClient    = null;
let storeCollection = null;
let storeReady     = false;

/**
 * Ensure the MongoDB connection is established and the collection is indexed.
 * @returns {Promise<import('mongodb').Collection|null>}
 */
async function ensureConnection() {
    if (storeReady) return storeCollection;
    if (!cfg.DOC_STORE_URI) return null;

    if (!storeClient) {
        storeClient = new MongoClient(cfg.DOC_STORE_URI, {
            serverSelectionTimeoutMS: 10_000,
        });
    }

    await storeClient.connect();
    storeCollection = storeClient
        .db(cfg.DOC_STORE_DB)
        .collection(cfg.DOC_STORE_COLLECTION);

    await storeCollection.createIndex(
        { session_id: 1, guild_id: 1, channel: 1, agent_id: 1 },
        { unique: true },
    );

    storeReady = true;
    log.info(
        'MongoDB connected (db=%s, collection=%s)',
        cfg.DOC_STORE_DB,
        cfg.DOC_STORE_COLLECTION,
    );
    return storeCollection;
}

/**
 * Upsert a finalized capture session into MongoDB.
 * @param {import('../recording/capture-session')} session
 * @param {string} [agentId] — Optional bot identifier for multi-bot mode
 */
async function persistToDocumentStore(session, agentId = '') {
    const col = await ensureConnection();
    if (!col) return;

    const plainText = fs.readFileSync(session.textFilePath, 'utf8');
    const structured = JSON.parse(fs.readFileSync(session.dataFilePath, 'utf8'));
    const timestamp = new Date().toISOString();

    await col.updateOne(
        {
            session_id: session.dateTag,
            guild_id:   String(session.guildId),
            channel:    session.channelLabel,
            agent_id:   agentId || '',
        },
        {
            $set: {
                session_id:       session.dateTag,
                guild_id:         String(session.guildId),
                channel:          session.channelLabel,
                agent_id:         agentId || '',
                started_at:       structured.started_at,
                ended_at:         structured.ended_at,
                duration_seconds: structured.duration_seconds,
                entries:          structured.entries,
                transcript_text:  plainText,
                txt_file_name:    path.basename(session.textFilePath),
                json_file_name:   path.basename(session.dataFilePath),
                updated_at:       timestamp,
            },
            $setOnInsert: {
                created_at: timestamp,
            },
        },
        { upsert: true },
    );

    log.info(
        'Upserted capture to MongoDB db=%s collection=%s session=%s',
        cfg.DOC_STORE_DB,
        cfg.DOC_STORE_COLLECTION,
        session.dateTag,
    );
}

module.exports = {
    ensureConnection,
    persistToDocumentStore,
};
