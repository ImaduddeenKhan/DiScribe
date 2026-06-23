'use strict';
/**
 * prefix-commands.js — Discord text commands for DiScribe
 * ==========================================================
 * Handles !record, !stop, !info, !dump, !download, !guide
 * All commands require the "Manage Channels" permission.
 */

const fs = require('fs');
const {
    EmbedBuilder,
    AttachmentBuilder,
    PermissionFlagsBits,
} = require('discord.js');
const cfg = require('../core/settings');
const { log } = require('../core/log-writer');
const { padTwo, formatDateTag, composeDailyKey } = require('../recording/capture-session');
const {
    findActiveCaptureForChannel,
    findGuildCaptures,
    findFirstGuildCapture,
    findGuildDailyCaptures,
    beginChannelCapture,
    haltChannelCapture,
    haltAllGuildCaptures,
    findMissingPermissions,
} = require('../recording/guild-coordinator');
const { flushAllSpeakers } = require('../recording/channel-recorder');

const COMMAND_PREFIX = '!';

/**
 * Check if the message author has Manage Channels permission.
 * Sends error reply and returns false if not.
 */
function verifyManagePermission(message) {
    if (!message.member?.permissions.has(PermissionFlagsBits.ManageChannels)) {
        message.reply('❌ You need **Manage Channels** permission for that command.')
            .catch(() => { /* ignore */ });
        return false;
    }
    return true;
}

// ─── Command implementations ─────────────────────────────────────────────────

async function handleRecord(message, liveCaptures, dailyCaptures, pendingJoins) {
    if (!verifyManagePermission(message)) return;
    if (!message.member.voice?.channel) {
        return message.reply('❌ You must be in a voice channel first.');
    }

    const targetChannel = message.member.voice.channel;
    const botMember = message.guild.members.me ?? await message.guild.members.fetchMe().catch(() => null);
    if (botMember) {
        const missing = findMissingPermissions(targetChannel, botMember);
        if (missing.length > 0) {
            return message.reply(
                `❌ Missing bot voice permissions in **${targetChannel.name}**: ${missing.map(({ label }) => label).join(', ')}`,
            );
        }
    }

    if (findActiveCaptureForChannel(liveCaptures, targetChannel)) {
        return message.reply(`⚠️ Already recording in **${targetChannel.name}**.`);
    }

    const started = await beginChannelCapture(targetChannel, liveCaptures, dailyCaptures, pendingJoins);
    if (started) {
        return message.reply(`✅ Joined **${targetChannel.name}** – recording started.`);
    }

    const existingGuild = findFirstGuildCapture(liveCaptures, message.guild.id);
    if (existingGuild && existingGuild.voiceChannel.id !== targetChannel.id) {
        return message.reply(
            `⚠️ Bot is already recording in **${existingGuild.voiceChannel.name}**. Discord allows one live voice connection per guild for a bot account.`,
        );
    }

    return message.reply('❌ Failed to start recording. Check voice permissions and the bot logs.');
}

async function handleStop(message, liveCaptures) {
    if (!verifyManagePermission(message)) return;
    const memberChannel = message.member.voice?.channel ?? null;

    if (memberChannel && findActiveCaptureForChannel(liveCaptures, memberChannel)) {
        await message.reply(`⏸ Pausing recording in **${memberChannel.name}**…`);
        await haltChannelCapture(memberChannel, liveCaptures);
        return;
    }

    const guildCaptures = findGuildCaptures(liveCaptures, message.guild.id);
    if (guildCaptures.length === 0) {
        return message.reply('❌ Bot is not recording in this server.');
    }
    await message.reply(`⏸ Pausing all active recordings (${guildCaptures.length})…`);
    await haltAllGuildCaptures(message.guild, liveCaptures);
}

async function handleInfo(message, liveCaptures, dailyCaptures) {
    const guildCaptures = findGuildCaptures(liveCaptures, message.guild.id);
    const dailySessions = findGuildDailyCaptures(dailyCaptures, message.guild.id);

    if (guildCaptures.length === 0 && dailySessions.length === 0) {
        return message.reply('😴 No active or paused daily recording session.');
    }

    const channelMap = new Map();
    for (const sess of dailySessions) channelMap.set(sess.channelLabel, { session: sess, active: null });
    for (const info of guildCaptures) {
        const label = info.session.channelLabel;
        const prev = channelMap.get(label) ?? { session: info.session, active: null };
        prev.active = info;
        channelMap.set(label, prev);
    }

    const lines = [];
    for (const [label, entry] of channelMap.entries()) {
        const state = entry.active ? 'Recording' : 'Paused';
        const session = entry.session;
        const elapsed = Math.floor((Date.now() - session.beganAt.getTime()) / 1000);
        const h = Math.floor(elapsed / 3600);
        const m = Math.floor((elapsed % 3600) / 60);
        const s = elapsed % 60;
        lines.push(`• #${label} — ${state} — ${padTwo(h)}h ${padTwo(m)}m ${padTwo(s)}s — ${session.segments.length} segments`);
    }

    const embed = new EmbedBuilder()
        .setTitle('📊 Daily Capture Status (Guild)')
        .setColor(0xF39C12)
        .addFields(
            { name: 'Active channels', value: String(guildCaptures.length), inline: true },
            { name: 'Today captures',  value: String(dailySessions.length), inline: true },
            { name: 'STT Model',       value: `Deepgram ${cfg.RECOGNITION_MODEL} (${cfg.RECOGNITION_LANGUAGE})`, inline: true },
            { name: 'Channels',        value: lines.join('\n').slice(0, 1024) || '–', inline: false },
        )
        .setTimestamp();
    await message.reply({ embeds: [embed] });
}

async function handleDump(message, liveCaptures) {
    if (!verifyManagePermission(message)) return;
    const guildCaptures = findGuildCaptures(liveCaptures, message.guild.id);
    if (guildCaptures.length === 0) {
        return message.reply('❌ No active session.');
    }
    await message.reply(`⏳ Flushing buffers for ${guildCaptures.length} channel(s)…`);
    for (const info of guildCaptures) {
        await flushAllSpeakers(info.speakerBuffers, info.speakerStates, info.session, info.outputChannel, message.guild, false);
    }
    await message.reply('✅ Flush complete for all active channels.');
}

async function handleDownload(message, liveCaptures, dailyCaptures) {
    const memberChannel = message.member.voice?.channel ?? null;
    let session = null;

    if (memberChannel) {
        session = findActiveCaptureForChannel(liveCaptures, memberChannel)?.session ??
            dailyCaptures.get(composeDailyKey(message.guild.id, memberChannel.name, formatDateTag()));
    }

    if (!session) {
        const sessions = findGuildDailyCaptures(dailyCaptures, message.guild.id);
        session = sessions[0] ?? null;
    }

    if (!session) {
        return message.reply('❌ No daily capture for today.');
    }

    const { size } = fs.statSync(session.textFilePath);
    if (size < 8_000_000) {
        await message.reply({
            content: '📄 Current transcript:',
            files:   [new AttachmentBuilder(session.textFilePath)],
        });
    } else {
        await message.reply(`📄 Transcript too large — find it at \`${session.textFilePath}\`.`);
    }
}

async function handleGuide(message) {
    const embed = new EmbedBuilder()
        .setTitle('🎙 DiScribe – Commands')
        .setColor(0x5865F2)
        .addFields(
            { name: 'Auto behaviour', value: `Bot records one active voice channel per guild at a time. It automatically tracks the voice channel with the most human users and switches when another channel becomes more populated. If no humans remain in voice, recording pauses. Transcripts are flushed every ${cfg.PERIODIC_FLUSH_SEC}s using Deepgram ${cfg.RECOGNITION_MODEL} (${cfg.RECOGNITION_LANGUAGE}).`, inline: false },
            { name: 'Daily files',    value: `One transcript per guild + channel + day (${cfg.DISPLAY_TIMEZONE}); empty channel pauses, 23:59 finalizes.`, inline: false },
            { name: '!record',        value: 'Manually start recording (Manage Channels)',   inline: false },
            { name: '!stop',          value: 'Pause recording now (Manage Channels)',        inline: false },
            { name: '!dump',          value: 'Force-flush audio buffers to Deepgram now',    inline: false },
            { name: '!info',          value: 'Session info + live capture status per channel', inline: false },
            { name: '!download',      value: 'Download the in-progress transcript',          inline: false },
            { name: '!guide',         value: 'This message',                                  inline: false },
        );
    await message.reply({ embeds: [embed] });
}

// ─── Message router ───────────────────────────────────────────────────────────

/**
 * Install the prefix command handler on a Discord client.
 * @param {import('discord.js').Client} discordClient
 * @param {Map} liveCaptures
 * @param {Map} dailyCaptures
 * @param {Set} pendingJoins
 */
function installCommandHandler(discordClient, liveCaptures, dailyCaptures, pendingJoins) {
    const { Events } = require('discord.js');

    discordClient.on(Events.MessageCreate, async (message) => {
        if (message.author.bot) return;
        if (!message.content.startsWith(COMMAND_PREFIX)) return;
        if (!message.guild) return;

        const tokens = message.content.slice(COMMAND_PREFIX.length).trim().split(/\s+/);
        const verb   = tokens.shift().toLowerCase();

        try {
            switch (verb) {
                case 'record':   return await handleRecord(message, liveCaptures, dailyCaptures, pendingJoins);
                case 'stop':     return await handleStop(message, liveCaptures);
                case 'info':     return await handleInfo(message, liveCaptures, dailyCaptures);
                case 'dump':     return await handleDump(message, liveCaptures);
                case 'download': return await handleDownload(message, liveCaptures, dailyCaptures);
                case 'guide':    return await handleGuide(message);
            }
        } catch (err) {
            log.error('Command error !%s: %s', verb, err.message);
            await message.reply(`❌ ${err.message}`).catch(() => { /* ignore */ });
        }
    });
}

module.exports = {
    COMMAND_PREFIX,
    installCommandHandler,
};
