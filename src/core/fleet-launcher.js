'use strict';
/**
 * fleet-launcher.js — Multi-bot entry point for DiScribe
 * =========================================================
 * Reads bot definitions from instances.json (or env override) and launches
 * multiple Discord client instances in one Node.js process. Each agent gets
 * its own session state, transcription sub-folder, and voice connection.
 *
 * Usage:
 *   node src/core/fleet-launcher.js
 *   DISCRIBE_INSTANCES=./custom-instances.json node src/core/fleet-launcher.js
 *
 * Shared resources:
 *   • Deepgram API client (single API key)
 *   • MongoDB connection pool
 *   • Google Drive client (single service-account)
 *
 * Per-agent isolation:
 *   • Own Discord.js Client + token
 *   • Own transcription sub-folder (transcriptions/<agentId>/)
 *   • Own daily capture map
 *   • Own audio buffers per user
 */

const fs   = require('fs');
const path = require('path');
const util = require('util');

const {
    Client,
    GatewayIntentBits,
    Events,
    EmbedBuilder,
    AttachmentBuilder,
    PermissionFlagsBits,
    ChannelType,
} = require('discord.js');
const { getVoiceConnection } = require('@discordjs/voice');

const cfg = require('./settings');
const { log, claimProcessLock, freeProcessLock, closeOutputStream, describeError } = require('./log-writer');
const { launchFleetStatusServer, stopStatusServer } = require('../health/status-server');
const { reportCloudDriveStatus } = require('../storage/cloud-drive');
const { flushAllSpeakers, concludeSessionArtifacts } = require('../recording/channel-recorder');
const {
    findMissingPermissions,
    countHumanMembers,
    buildRuntimeKey,
    findGuildCaptures,
    beginChannelCapture,
    haltChannelCapture,
    haltAllGuildCaptures,
    concludeAllDailyCaptures,
    locateOrCreateDailyCapture,
} = require('../recording/guild-coordinator');
const { CaptureSession, formatDateTag, padTwo, localDateParts } = require('../recording/capture-session');

// ─── Load instances configuration ─────────────────────────────────────────────
const INSTANCES_PATH = process.env.DISCRIBE_INSTANCES
    ?? path.join(cfg.PACKAGE_ROOT, 'instances.json');

function loadInstanceConfigs() {
    if (!fs.existsSync(INSTANCES_PATH)) {
        log.error('Instances config not found at %s. Create instances.json or set DISCRIBE_INSTANCES.', INSTANCES_PATH);
        log.error('See instances.example.json for the expected format.');
        process.exit(1);
    }
    try {
        return JSON.parse(fs.readFileSync(INSTANCES_PATH, 'utf8'));
    } catch (err) {
        log.error('Failed to parse instances config: %s', err.message);
        process.exit(1);
    }
}

function normalizeChannelKey(name) {
    return String(name ?? '').trim().toLowerCase();
}

// ═══════════════════════════════════════════════════════════════════════════════
// AgentInstance — encapsulates one Discord client + its dedicated channel logic
// ═══════════════════════════════════════════════════════════════════════════════

class AgentInstance {
    /**
     * @param {object} config
     * @param {string} config.agentId       — Unique identifier
     * @param {string} config.tokenEnvVar   — Env var name containing the Discord token
     * @param {string} config.targetChannel — Channel name (or null for roaming)
     * @param {string} config.label         — Human-readable name
     * @param {string} [config.guildFilter] — Only act in this guild (optional)
     * @param {string} [config.behavior]    — 'static' or 'roaming'
     * @param {string[]} [config.excludedChannels] — Channels to skip in roaming mode
     */
    constructor(config) {
        this.agentId        = config.agentId;
        this.targetChannel  = config.targetChannel;
        this.label          = config.label ?? config.agentId;
        this.guildFilter    = config.guildFilter ?? null;
        this.token          = process.env[config.tokenEnvVar] ?? '';
        this.tokenEnvVar    = config.tokenEnvVar;
        this.behavior       = config.behavior ?? 'static';
        this.ignoredChannels = new Set((config.excludedChannels ?? []).map(normalizeChannelKey));

        // Per-agent transcription directory
        this.outputDir = path.join(cfg.CAPTURE_OUTPUT_DIR, this.agentId);
        fs.mkdirSync(this.outputDir, { recursive: true });

        // Per-agent state
        this.dailyCaptures    = new Map();
        this.liveCaptures     = new Map();
        this.pendingJoins     = new Set();
        this.coordinatingGuilds = new Set();
        this.pendingReconciles = new Set();

        // Discord client
        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildVoiceStates,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.GuildMembers,
            ],
        });

        this.ready = false;
        this._wireEventHandlers();
    }

    _emit(severity, ...args) {
        log[severity]('[%s] %s', this.agentId, util.format(...args));
    }

    // ── Channel resolution ────────────────────────────────────────────────

    _resolveTargetChannel(guild) {
        if (this.behavior === 'roaming') return this._resolveRoamingChannel(guild);
        if (this.guildFilter && guild.name.trim().toLowerCase() !== this.guildFilter.trim().toLowerCase()) return null;
        return guild.channels.cache.find(
            ch => ch.type === ChannelType.GuildVoice && ch.name === this.targetChannel,
        ) ?? null;
    }

    _isChannelIgnored(channel) {
        return this.ignoredChannels.has(normalizeChannelKey(channel?.name));
    }

    _isRoamingEligible(channel) {
        return channel?.type === ChannelType.GuildVoice && !this._isChannelIgnored(channel);
    }

    _resolveRoamingChannel(guild, currentChannelId = null) {
        const ranked = guild.channels.cache
            .filter(ch => this._isRoamingEligible(ch))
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

    // ── Session helpers ───────────────────────────────────────────────────

    _findActiveInGuild(guildId) {
        for (const info of this.liveCaptures.values()) {
            if (String(info.voiceChannel.guild.id) === String(guildId)) return info;
        }
        return null;
    }

    _buildDailyCapture(guildId, channelLabel) {
        return locateOrCreateDailyCapture(this.dailyCaptures, guildId, channelLabel, this.agentId);
    }

    // ── Reconcile ─────────────────────────────────────────────────────────

    async reconcile(guild) {
        const guildId = String(guild.id);
        if (this.coordinatingGuilds.has(guildId)) {
            this.pendingReconciles.add(guildId);
            return;
        }
        this.coordinatingGuilds.add(guildId);

        try {
            do {
                this.pendingReconciles.delete(guildId);
                await new Promise(resolve => setTimeout(resolve, 1000));

                if (this.behavior === 'roaming') {
                    const active = this._findActiveInGuild(guild.id);
                    const preferred = this._resolveRoamingChannel(guild, active?.voiceChannel.id ?? null);

                    if (!preferred) {
                        if (active) await haltChannelCapture(active.voiceChannel, this.liveCaptures, this.agentId);
                        continue;
                    }

                    if (!active) {
                        await beginChannelCapture(preferred, this.liveCaptures, this.dailyCaptures, this.pendingJoins, this.agentId);
                        continue;
                    }

                    if (active.voiceChannel.id === preferred.id) continue;

                    this._emit('info', 'Switching from #%s (%d) to #%s (%d)',
                        active.voiceChannel.name, countHumanMembers(active.voiceChannel),
                        preferred.name, countHumanMembers(preferred));

                    await haltChannelCapture(active.voiceChannel, this.liveCaptures, this.agentId);
                    await beginChannelCapture(preferred, this.liveCaptures, this.dailyCaptures, this.pendingJoins, this.agentId);
                    continue;
                }

                // Static mode — find dedicated channel
                const target = this._resolveTargetChannel(guild);
                if (!target) continue;

                const humans = countHumanMembers(target);
                const key = buildRuntimeKey(guild.id, target.id);
                const isActive = this.liveCaptures.has(key);

                if (humans > 0 && !isActive) {
                    await beginChannelCapture(target, this.liveCaptures, this.dailyCaptures, this.pendingJoins, this.agentId);
                } else if (humans === 0) {
                    if (isActive) {
                        await haltChannelCapture(target, this.liveCaptures, this.agentId);
                    } else {
                        const staleLink = getVoiceConnection(guild.id, this.agentId);
                        if (staleLink) { try { staleLink.destroy(); } catch {} }
                        this.pendingJoins.delete(key);
                    }
                }
            } while (this.pendingReconciles.has(guildId));
        } finally {
            this.coordinatingGuilds.delete(guildId);
        }
    }

    // ── Daily finalization ─────────────────────────────────────────────────

    async concludeAllDaily() {
        await concludeAllDailyCaptures(this.liveCaptures, this.dailyCaptures, this.agentId);
    }

    // ── Event handlers ────────────────────────────────────────────────────

    _wireEventHandlers() {
        this.client.once(Events.ClientReady, async (c) => {
            this.ready = true;
            this._emit('info', 'Logged in as %s (ID: %s)', c.user.tag, c.user.id);

            for (const g of c.guilds.cache.values()) {
                this._emit('info', '  Guild: %s', g.name);
                const target = this._resolveTargetChannel(g);
                if (this.behavior === 'roaming') {
                    const excluded = [...this.ignoredChannels].join(', ');
                    this._emit('info', '  Roaming enabled; excluded: %s', excluded || 'none');
                    if (target) this._emit('info', '  Current preferred: #%s', target.name);
                } else if (target) {
                    this._emit('info', '  Target found: #%s (ID: %s)', target.name, target.id);
                } else {
                    this._emit('warn', '  Target "%s" NOT FOUND in %s', this.targetChannel, g.name);
                }
            }

            for (const guild of c.guilds.cache.values()) {
                try { await this.reconcile(guild); }
                catch (err) { this._emit('error', 'Startup reconcile failed for %s: %s', guild.name, err.message); }
            }
        });

        this.client.on(Events.Error, (err) => {
            this._emit('error', 'Discord client error: %s', describeError(err));
        });

        this.client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
            const member = newState.member ?? oldState.member;
            if (!member || member.user.bot) return;

            if (this.behavior === 'roaming') {
                const oldCh = oldState.channel;
                const newCh = newState.channel;
                if (this._isRoamingEligible(oldCh) || this._isRoamingEligible(newCh)) {
                    try { await this.reconcile(member.guild); }
                    catch (err) { this._emit('error', 'Reconcile error: %s', err.message); }
                }
                return;
            }

            const target = this._resolveTargetChannel(member.guild);
            if (!target) return;
            if (oldState.channelId === target.id || newState.channelId === target.id) {
                try { await this.reconcile(member.guild); }
                catch (err) { this._emit('error', 'Reconcile error: %s', err.message); }
            }
        });

        // ── Prefix commands ───────────────────────────────────────────────
        const PREFIX = '!';
        this.client.on(Events.MessageCreate, async (message) => {
            if (message.author.bot) return;
            if (!message.content.startsWith(PREFIX)) return;
            if (!message.guild) return;

            const tokens = message.content.slice(PREFIX.length).trim().split(/\s+/);
            const verb   = tokens.shift().toLowerCase();

            try {
                switch (verb) {
                    case 'record':   return await this._onRecord(message);
                    case 'stop':     return await this._onStop(message);
                    case 'info':     return await this._onInfo(message);
                    case 'dump':     return await this._onDump(message);
                    case 'download': return await this._onDownload(message);
                    case 'guide':    return await this._onGuide(message);
                }
            } catch (err) {
                this._emit('error', 'Command error !%s: %s', verb, err.message);
                await message.reply(`❌ [${this.agentId}] ${err.message}`).catch(() => {});
            }
        });
    }

    _checkPermission(message) {
        if (!message.member?.permissions.has(PermissionFlagsBits.ManageChannels)) {
            message.reply('❌ You need **Manage Channels** permission.').catch(() => {});
            return false;
        }
        return true;
    }

    async _onRecord(message) {
        if (!this._checkPermission(message)) return;
        const target = this._resolveTargetChannel(message.guild);
        if (!target) return message.reply(`❌ [${this.agentId}] Channel **${this.targetChannel}** not found.`);

        const key = buildRuntimeKey(message.guild.id, target.id);
        if (this.liveCaptures.has(key)) {
            return message.reply(`⚠️ [${this.agentId}] Already recording in **${this.targetChannel}**.`);
        }
        const started = await beginChannelCapture(target, this.liveCaptures, this.dailyCaptures, this.pendingJoins, this.agentId);
        if (started) return message.reply(`✅ [${this.agentId}] Joined **${this.targetChannel}** – recording.`);
        return message.reply(`❌ [${this.agentId}] Failed to start recording. Check logs.`);
    }

    async _onStop(message) {
        if (!this._checkPermission(message)) return;
        if (this.behavior === 'roaming') {
            const active = this._findActiveInGuild(message.guild.id);
            if (!active) return message.reply(`❌ [${this.agentId}] Not currently recording.`);
            await message.reply(`⏸ [${this.agentId}] Pausing recording in **${active.voiceChannel.name}**…`);
            await haltChannelCapture(active.voiceChannel, this.liveCaptures, this.agentId);
            return;
        }

        const target = this._resolveTargetChannel(message.guild);
        if (!target) return message.reply(`❌ [${this.agentId}] Channel not found.`);
        const key = buildRuntimeKey(message.guild.id, target.id);
        if (!this.liveCaptures.has(key)) return message.reply(`❌ [${this.agentId}] Not currently recording.`);
        await message.reply(`⏸ [${this.agentId}] Pausing recording…`);
        await haltChannelCapture(target, this.liveCaptures, this.agentId);
    }

    async _onInfo(message) {
        const today = formatDateTag(new Date());
        const sessions = [];
        for (const [key, session] of this.dailyCaptures.entries()) {
            if (!key.endsWith(`::${today}`)) continue;
            if (String(session.guildId) === String(message.guild.id)) sessions.push(session);
        }

        if (this.liveCaptures.size === 0 && sessions.length === 0) {
            return message.reply(`😴 [${this.agentId}] No active session.`);
        }

        const lines = sessions.map(s => {
            const dur = Math.floor((Date.now() - s.beganAt.getTime()) / 1000);
            const h = Math.floor(dur / 3600), m = Math.floor((dur % 3600) / 60), sec = dur % 60;
            const isActive = [...this.liveCaptures.values()].some(i => i.session === s);
            return `• #${s.channelLabel} — ${isActive ? 'Recording' : 'Paused'} — ${padTwo(h)}h ${padTwo(m)}m ${padTwo(sec)}s — ${s.segments.length} segments`;
        });

        const embed = new EmbedBuilder()
            .setTitle(`📊 ${this.agentId} Status`)
            .setColor(0xF39C12)
            .addFields(
                { name: 'Agent',     value: this.label,          inline: true },
                { name: 'Channel',   value: this.targetChannel ?? 'Roaming', inline: true },
                { name: 'STT Model', value: `Deepgram ${cfg.RECOGNITION_MODEL} (${cfg.RECOGNITION_LANGUAGE})`, inline: true },
                { name: 'Sessions',  value: lines.join('\n').slice(0, 1024) || '–', inline: false },
            )
            .setTimestamp();
        await message.reply({ embeds: [embed] });
    }

    async _onDump(message) {
        if (!this._checkPermission(message)) return;
        if (this.liveCaptures.size === 0) return message.reply(`❌ [${this.agentId}] No active session.`);
        await message.reply(`⏳ [${this.agentId}] Flushing buffers…`);
        for (const info of this.liveCaptures.values()) {
            await flushAllSpeakers(info.speakerBuffers, info.speakerStates, info.session, info.outputChannel, info.voiceChannel.guild, false);
        }
        await message.reply(`✅ [${this.agentId}] Flush complete.`);
    }

    async _onDownload(message) {
        const today = formatDateTag(new Date());
        let session = null;
        for (const [key, s] of this.dailyCaptures.entries()) {
            if (!key.endsWith(`::${today}`)) continue;
            if (String(s.guildId) === String(message.guild.id)) { session = s; break; }
        }
        if (!session) return message.reply(`❌ [${this.agentId}] No daily capture for today.`);

        const { size } = fs.statSync(session.textFilePath);
        if (size < 8_000_000) {
            await message.reply({
                content: `📄 [${this.agentId}] Current transcript:`,
                files: [new AttachmentBuilder(session.textFilePath)],
            });
        } else {
            await message.reply(`📄 [${this.agentId}] Transcript too large — find it at \`${session.textFilePath}\`.`);
        }
    }

    async _onGuide(message) {
        const embed = new EmbedBuilder()
            .setTitle(`🎙 ${this.agentId} (${this.label}) — Commands`)
            .setColor(0x5865F2)
            .addFields(
                { name: this.behavior === 'roaming' ? 'Roaming rule' : 'Dedicated channel', value: this.behavior === 'roaming' ? 'This agent records the most populated non-excluded voice channel.' : `This agent only records **#${this.targetChannel}**. It auto-joins when someone enters and leaves when empty.`, inline: false },
                { name: '!record',   value: 'Manually start recording (Manage Channels)',  inline: false },
                { name: '!stop',     value: 'Pause recording now (Manage Channels)',        inline: false },
                { name: '!dump',     value: 'Force-flush audio buffers',                    inline: false },
                { name: '!info',     value: 'Session info',                                  inline: false },
                { name: '!download', value: 'Download current transcript',                  inline: false },
                { name: '!guide',    value: 'This message',                                  inline: false },
            );
        await message.reply({ embeds: [embed] });
    }

    // ── Login/destroy ─────────────────────────────────────────────────────

    async login() {
        if (!this.token) {
            this._emit('warn', 'SKIPPED — no token found in env var "%s"', this.tokenEnvVar);
            return false;
        }
        try {
            await this.client.login(this.token);
            return true;
        } catch (err) {
            this._emit('error', 'Login FAILED: %s', describeError(err));
            return false;
        }
    }

    async destroy() {
        try { await this.concludeAllDaily(); } catch (err) {
            this._emit('error', 'Finalize error during destroy: %s', err.message);
        }
        try { this.client.destroy(); } catch { /* ignore */ }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Process lifecycle
// ═══════════════════════════════════════════════════════════════════════════════

const agentPool = [];

// ── Daily finalization ────────────────────────────────────────────────────────
let lastDailyFinalizeDate = null;

const dailyTimerId = setInterval(async () => {
    const now = new Date();
    const p   = localDateParts(now);
    const dateId = `${p.year}-${p.month}-${p.day}`;

    if (p.hour === 23 && p.minute === 59 && lastDailyFinalizeDate !== dateId) {
        log.info('23:59 reached in %s — concluding all agent sessions', cfg.DISPLAY_TIMEZONE);
        for (const agent of agentPool) {
            try { await agent.concludeAllDaily(); }
            catch (err) { log.error('[%s] Daily conclude error: %s', agent.agentId, err.message); }
        }
        lastDailyFinalizeDate = dateId;
    }

    if (p.hour === 0 && p.minute === 0) lastDailyFinalizeDate = null;
}, 60_000);
if (typeof dailyTimerId.unref === 'function') dailyTimerId.unref();

// ── Shutdown ──────────────────────────────────────────────────────────────────
let terminationPromise = null;

async function gracefulTermination(signal) {
    if (terminationPromise) return terminationPromise;

    terminationPromise = (async () => {
        log.warn('Received %s; shutting down all agents.', signal);

        for (const agent of agentPool) {
            try { await agent.destroy(); }
            catch (err) { log.error('[%s] Destroy error: %s', agent.agentId, err.message); }
        }

        await stopStatusServer();
        clearInterval(dailyTimerId);
        freeProcessLock();
        if (!require('./log-writer')._logStream?.destroyed) closeOutputStream();
    })();

    return terminationPromise;
}

function registerSignalHandlers() {
    process.on('warning', (w) => log.warn('Process warning: %s', describeError(w)));
    process.on('unhandledRejection', (r) => log.error('Unhandled rejection: %s', describeError(r)));
    process.on('uncaughtException', async (err) => {
        log.error('Uncaught exception: %s', describeError(err));
        await gracefulTermination('uncaughtException');
        process.exit(1);
    });
    for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, async () => { await gracefulTermination(sig); process.exit(0); });
    }
    process.on('exit', () => {
        freeProcessLock();
        closeOutputStream();
    });
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
    claimProcessLock();
    registerSignalHandlers();

    const configs = loadInstanceConfigs();

    log.info('══════════════════════════════════════════════');
    log.info('  DiScribe Fleet Launcher — Starting %d Agent(s)', configs.length);
    log.info('══════════════════════════════════════════════');
    log.info('Deepgram model=%s language=%s flush=%ss', cfg.RECOGNITION_MODEL, cfg.RECOGNITION_LANGUAGE, cfg.PERIODIC_FLUSH_SEC);
    log.info('Transcriptions base dir: %s', cfg.CAPTURE_OUTPUT_DIR);
    log.info('MongoDB: %s', cfg.DOC_STORE_URI ? 'ENABLED' : 'DISABLED');
    reportCloudDriveStatus();

    if (!cfg.SPEECH_API_KEY) {
        log.error('FATAL: DEEPGRAM_API_KEY_DISCORD is not set.');
        process.exit(1);
    }

    let loginCount = 0;
    let skipCount  = 0;

    for (const config of configs) {
        const agent = new AgentInstance(config);
        agentPool.push(agent);

        if (!agent.token) {
            log.info('[%s] ⏭ SKIPPED — token not yet configured (env var: %s)', config.agentId, config.tokenEnvVar);
            skipCount++;
            continue;
        }

        log.info('[%s] Logging in → target: "%s"', config.agentId, config.targetChannel ?? 'roaming');
        const success = await agent.login();
        if (success) {
            loginCount++;
        } else {
            log.error('[%s] Login failed — agent will not run', config.agentId);
        }
    }

    launchFleetStatusServer(agentPool);

    log.info('══════════════════════════════════════════════');
    log.info('  %d agent(s) logged in, %d skipped (no token)', loginCount, skipCount);
    log.info('══════════════════════════════════════════════');

    if (loginCount === 0) {
        log.error('No agents could log in. Check tokens in .env. Exiting.');
        process.exit(1);
    }
}

if (require.main === module) {
    main().catch(err => {
        log.error('FATAL startup error: %s', describeError(err));
        process.exit(1);
    });
}
