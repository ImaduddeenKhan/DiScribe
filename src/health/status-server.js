'use strict';
/**
 * status-server.js — HTTP health & readiness endpoint
 * =====================================================
 * Exposes GET /health and GET /ready for container orchestrators,
 * process managers, and cPanel-style hosting that expects an HTTP listener.
 */

const http = require('http');
const cfg  = require('../core/settings');
const { log, LOG_FILE_PATH, describeError } = require('../core/log-writer');

let serverInstance = null;

/**
 * State reference injected from the entry point so the health endpoint
 * can report the current runtime condition without circular imports.
 * @type {{ startedAt: string, ready: boolean, fatalError: string|null, liveCaptures: Map, dailyCaptures: Map }}
 */
let runtimeRef = {
    startedAt: new Date().toISOString(),
    ready: false,
    fatalError: null,
    liveCaptures: new Map(),
    dailyCaptures: new Map(),
};

function setRuntimeReference(ref) {
    runtimeRef = ref;
}

function buildSnapshot() {
    return {
        status: runtimeRef.fatalError ? 'error' : runtimeRef.ready ? 'ready' : 'starting',
        started_at: runtimeRef.startedAt,
        uptime_seconds: Math.floor(process.uptime()),
        active_captures: runtimeRef.liveCaptures?.size ?? 0,
        daily_captures: runtimeRef.dailyCaptures?.size ?? 0,
        log_file: LOG_FILE_PATH,
        output_dir: cfg.CAPTURE_OUTPUT_DIR,
    };
}

function respondJson(res, statusCode) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(buildSnapshot()));
}

function launchStatusServer() {
    if (serverInstance) return serverInstance;

    serverInstance = http.createServer((req, res) => {
        const route = req.url ?? '/';

        if (route === '/' || route === '/health') {
            return respondJson(res, 200);
        }

        if (route === '/ready') {
            const code = runtimeRef.ready && !runtimeRef.fatalError ? 200 : 503;
            return respondJson(res, code);
        }

        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return undefined;
    });

    serverInstance.listen(cfg.STATUS_SERVER_PORT, cfg.STATUS_SERVER_HOST, () => {
        log.info(
            'Health server listening on http://%s:%d (log=%s)',
            cfg.STATUS_SERVER_HOST,
            cfg.STATUS_SERVER_PORT,
            LOG_FILE_PATH,
        );
    });

    serverInstance.on('error', (err) => {
        log.error('Health server error: %s', describeError(err));
    });

    return serverInstance;
}

async function stopStatusServer() {
    if (!serverInstance) return;
    const ref = serverInstance;
    serverInstance = null;
    await new Promise((resolve) => ref.close(() => resolve()));
}

// ─── Fleet-mode snapshot builder ──────────────────────────────────────────────
/**
 * Build health snapshot for multi-bot fleet mode.
 * @param {Array} agentList — Array of AgentInstance objects
 */
function buildFleetSnapshot(agentList) {
    return {
        status: 'running',
        pid: process.pid,
        uptime_seconds: Math.floor(process.uptime()),
        agents: agentList.map(a => ({
            agentId:        a.agentId,
            targetChannel:  a.targetChannel,
            ready:          a.ready,
            hasToken:       !!a.token,
            liveCaptures:   a.liveCaptures.size,
            dailyCaptures:  a.dailyCaptures.size,
        })),
    };
}

function launchFleetStatusServer(agentList) {
    if (serverInstance) return serverInstance;

    serverInstance = http.createServer((req, res) => {
        const route = req.url ?? '/';

        if (route === '/' || route === '/health') {
            const snapshot = buildFleetSnapshot(agentList);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(snapshot, null, 2));
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Not found' }));
    });

    serverInstance.listen(cfg.STATUS_SERVER_PORT, cfg.STATUS_SERVER_HOST, () => {
        log.info('Health server listening on http://%s:%d', cfg.STATUS_SERVER_HOST, cfg.STATUS_SERVER_PORT);
    });

    serverInstance.on('error', (err) => {
        log.error('Health server error: %s', describeError(err));
    });

    return serverInstance;
}

module.exports = {
    setRuntimeReference,
    launchStatusServer,
    stopStatusServer,
    launchFleetStatusServer,
};
