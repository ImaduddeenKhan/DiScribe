<p align="center">
  <img src="discribe_logo.png" alt="DiScribe Logo" width="200" />
</p>

<h1 align="center">DiScribe</h1>

<p align="center">
  <strong>The self-hostable, zero-config voice transcription fleet for Discord.</strong><br />
  Capture every word. Own every transcript. Deploy in five minutes.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge" alt="MIT License" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-≥20.0-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js" /></a>
  <a href="https://discord.js.org/"><img src="https://img.shields.io/badge/Discord.js-v14-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord.js v14" /></a>
  <a href="https://deepgram.com/"><img src="https://img.shields.io/badge/STT-Deepgram_Nova--3-13EF93?style=for-the-badge" alt="Deepgram Nova-3" /></a>
  <a href="https://www.mongodb.com/"><img src="https://img.shields.io/badge/MongoDB-Optional-47A248?style=for-the-badge&logo=mongodb&logoColor=white" alt="MongoDB" /></a>
  <a href="https://drive.google.com/"><img src="https://img.shields.io/badge/Google_Drive-Sync-4285F4?style=for-the-badge&logo=googledrive&logoColor=white" alt="Google Drive" /></a>
</p>

<p align="center">
  <a href="#-quick-start">Quick Start</a> · 
  <a href="#-configuration-reference">Configuration</a> · 
  <a href="#-multi-instance-fleet-mode">Fleet Mode</a> · 
  <a href="#-production-deployment">Deploy</a> · 
  <a href="#-contributing">Contribute</a>
</p>

---

## 🤖 One-Click Fork & Setup with AI

> **Using GitHub Copilot, Cursor, Claude Code, Windsurf, or any AI coding agent?**  
> Paste the prompt below into your IDE agent to automatically fork, clone, install, and configure DiScribe:

<details>
<summary><strong>📋 Click to copy the AI Agent Prompt</strong></summary>

```
Fork and clone the repository https://github.com/ImaduddeenKhan/DiScribe into my current workspace. Then:

1. Run `git clone https://github.com/ImaduddeenKhan/DiScribe.git && cd DiScribe && npm install`
2. Copy `.env.example` to `.env`
3. Open `.env` and add placeholder comments reminding me to fill in:
   - DISCORD_BOT_TOKEN (from https://discord.com/developers/applications)
   - DEEPGRAM_API_KEY_DISCORD (from https://console.deepgram.com/)
4. Verify the install succeeded by running `node -e "require('./src/core/settings')"`
5. Print a summary of the project structure and how to start the bot with `npm start`

Do NOT start the bot — just prepare everything so I can fill in my API keys and run `npm start` when ready.
```

</details>

---

## 💡 What is DiScribe?

**For Everyone:** DiScribe is a Discord bot that listens to voice conversations and automatically writes down everything that's said — like a personal secretary for your Discord server. It creates neat, organized transcripts that you can read, search, and archive.

**For Developers:** DiScribe captures per-user Opus audio streams from Discord voice channels, applies a custom Voice Activity Detector (VAD) to drop silence before sending data to Deepgram's Nova-3 multilingual STT engine, and persists speaker-tagged transcripts to local files, MongoDB, and Google Drive — all with zero configuration beyond two API keys.

### Why DiScribe?

| Problem | DiScribe Solution |
|:--------|:-----------------|
| Third-party bots upload your audio to unknown servers | **100% self-hosted** — audio goes directly to Deepgram's API from your machine. No middleman. |
| Expensive monthly subscriptions | **Pay-per-use** — only pay for actual speech. VAD drops silence *before* API calls. |
| English-only or poor multilingual support | **30+ languages** — auto-detects and transcribes English, Spanish, French, German, Japanese, Hindi, and more in the same session. |
| Manual "start recording" commands | **Fully automatic** — joins when humans enter voice, leaves when they're gone. |
| Single-channel limitation | **Fleet Mode** — run multiple bot accounts from one process to cover every channel. |

---

## ✨ Features

<table>
<tr>
<td width="50%">

### 🎙️ Core Transcription
- **Per-user stream isolation** — separate audio per speaker
- **Real-time Discord embeds** — live transcripts in `#transcriptions`
- **Smart Voice Activity Detection** — drops silence, saves API costs
- **Deepgram Nova-3** — state-of-the-art multilingual STT

</td>
<td width="50%">

### ⚡ Smart Automation
- **Auto-join & auto-leave** — no commands needed
- **Follows the crowd** — moves to the most populated channel
- **Daily session management** — auto-finalizes at 23:59
- **Crash-resilient** — incremental saves, never lose data

</td>
</tr>
<tr>
<td width="50%">

### 💾 Storage & Sync
- **Local files** — `.txt` (human-readable) + `.json` (structured)
- **MongoDB Atlas** — searchable, queryable transcript database
- **Google Drive** — automatic daily cloud backups
- **Incremental writes** — data is saved as it's captured

</td>
<td width="50%">

### 🚢 Fleet Orchestration
- **Multi-bot launcher** — one process, many bot accounts
- **Static & roaming modes** — pin bots to channels or let them roam
- **Channel exclusion** — skip AFK, music, or other channels
- **Shared Deepgram key** — single API key across the fleet

</td>
</tr>
</table>

---

## 📦 Prerequisites

| Requirement | Details |
|:-----------|:--------|
| **Node.js** | `v20.0.0` or higher ([download](https://nodejs.org/)) |
| **npm** | Included with Node.js |
| **Discord Bot Token** | Free — [Discord Developer Portal](https://discord.com/developers/applications) |
| **Deepgram API Key** | Free tier included — [Deepgram Console](https://console.deepgram.com/) |

> **💡 No native compilation needed.** DiScribe uses pure-JavaScript Opus decoding (`opusscript`), so it installs cleanly on macOS, Linux, and Windows without C++ compilers or build tools.

---

## 🚀 Quick Start

Get DiScribe running in under 5 minutes.

### Step 1 — Clone & Install

```bash
git clone https://github.com/ImaduddeenKhan/DiScribe.git
cd DiScribe
npm install
```

### Step 2 — Configure

```bash
cp .env.example .env     # Linux/macOS
# copy .env.example .env  # Windows CMD
```

Open `.env` and fill in your two required keys:

```env
DISCORD_BOT_TOKEN=your_discord_bot_token_here
DEEPGRAM_API_KEY_DISCORD=your_deepgram_api_key_here
```

### Step 3 — Launch

```bash
npm start
```

**That's it.** The bot logs in, scans your voice channels, and starts transcribing automatically when users join voice.

---

## 🔑 Getting Your API Keys

<details>
<summary><strong>Discord Bot Token</strong> (click to expand)</summary>

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications)
2. Click **New Application** → name it (e.g., "DiScribe")
3. Navigate to **Bot** → click **Reset Token** → copy the token
4. Under **Privileged Gateway Intents**, enable:
   - ✅ **Server Members Intent**
   - ✅ **Message Content Intent**
5. Go to **OAuth2 → URL Generator**:
   - Scopes: `bot`
   - Permissions: `View Channels`, `Send Messages`, `Embed Links`, `Attach Files`, `Read Message History`, `Connect`, `Speak`
6. Open the generated URL to invite the bot to your server
7. *(Optional)* Create a `#transcriptions` text channel — the bot auto-detects it

</details>

<details>
<summary><strong>Deepgram API Key</strong> (click to expand)</summary>

1. Sign up at [console.deepgram.com](https://console.deepgram.com/) — new accounts get **free starter credits**
2. Go to **API Keys** → **Create Key** → select **Member** role
3. Copy the key to `DEEPGRAM_API_KEY_DISCORD` in your `.env`

</details>

<details>
<summary><strong>Google Drive Sync</strong> (optional — click to expand)</summary>

1. Go to the [Google Cloud Console](https://console.cloud.google.com/) → create a project → enable the **Google Drive API**
2. **IAM & Admin → Service Accounts** → create a service account
3. Click the account → **Keys → Add Key → JSON** → download the file
4. Share your target Drive folder with the service account email as **Editor**
5. Set these in `.env`:
   ```env
   DISCORD_GDRIVE_SERVICE_ACCOUNT_JSON=./credentials/google-drive-key.json
   DISCORD_GDRIVE_FOLDER_ID=your-drive-folder-id
   ```

</details>

---

## ⚙️ Configuration Reference

All settings live in `.env`. Only two are required — everything else has sensible defaults.

### Required

| Variable | Description |
|:---------|:-----------|
| `DISCORD_BOT_TOKEN` | Discord bot token *(alias: `DISCORD_TOKEN`)* |
| `DEEPGRAM_API_KEY_DISCORD` | Deepgram API key *(alias: `DEEPGRAM_KEY`)* |

### Optional — General

| Variable | Default | Description |
|:---------|:--------|:-----------|
| `TIMEZONE` | `UTC` | IANA timezone for daily session boundaries |
| `PORT` | `5001` | HTTP health check server port |

### Optional — Speech & Audio

| Variable | Default | Description |
|:---------|:--------|:-----------|
| `DISCORD_BOT_DEEPGRAM_MODEL` | `nova-3` | Deepgram transcription model |
| `DISCORD_BOT_LANGUAGE` | `multi` | Language code (`multi` = auto-detect 30+ languages) |
| `DISCORD_BOT_FLUSH_INTERVAL_SEC` | `30` | Seconds between transcript flushes |
| `DISCORD_BOT_MIN_AUDIO_SEC` | `4.0` | Minimum speech duration to trigger transcription |
| `DISCORD_BOT_VAD_RMS_THRESHOLD` | `55` | VAD energy floor (lower = more sensitive) |
| `DISCORD_BOT_VAD_PREROLL_FRAMES` | `8` | Silent frames buffered before speech onset |
| `DISCORD_BOT_VAD_HANGOVER_FRAMES` | `12` | Trailing silent frames after speech ends |

### Optional — Cloud Storage

| Variable | Default | Description |
|:---------|:--------|:-----------|
| `DISCORD_GDRIVE_SERVICE_ACCOUNT_JSON` | — | Path to Google Cloud service account JSON |
| `DISCORD_GDRIVE_SERVICE_ACCOUNT_JSON_INLINE` | — | Or paste the full JSON inline |
| `DISCORD_GDRIVE_FOLDER_ID` | — | Target Google Drive folder ID or URL |
| `MONGO_URI` | — | MongoDB connection string for transcript persistence |

---

## ⌨️ Commands

DiScribe uses `!` prefix commands. Commands marked with 🔒 require the **Manage Channels** permission.

| Command | Access | Description |
|:--------|:-------|:-----------|
| `!record` | 🔒 | Join the user's voice channel and start recording |
| `!stop` | 🔒 | Disconnect and pause recording |
| `!dump` | 🔒 | Force-flush all speaker buffers to Deepgram immediately |
| `!info` | Public | Display session info, channel status, and STT model in use |
| `!download` | Public | Upload the current day's `.txt` transcript to chat |
| `!guide` | Public | Show the command reference embed |

---

## 🚢 Multi-Instance Fleet Mode

Discord limits a single bot to one voice channel per guild. Fleet Mode lets you run **multiple bot accounts from a single process** to cover every channel simultaneously.

### 1. Create `instances.json`

```json
[
  {
    "agentId": "LOBBY_AGENT",
    "tokenEnvVar": "LOBBY_BOT_TOKEN",
    "targetChannel": "Lobby",
    "label": "Lobby Transcriber",
    "behavior": "static"
  },
  {
    "agentId": "ROAMING_AGENT",
    "tokenEnvVar": "ROAMER_BOT_TOKEN",
    "targetChannel": null,
    "label": "Roaming Transcriber",
    "behavior": "roaming",
    "excludedChannels": ["AFK", "Music", "Lobby"]
  }
]
```

| Field | Description |
|:------|:-----------|
| `agentId` | Unique identifier for this bot instance |
| `tokenEnvVar` | Name of the `.env` variable holding this bot's Discord token |
| `targetChannel` | Channel name to pin to (`null` for roaming) |
| `behavior` | `"static"` (stays in one channel) or `"roaming"` (follows users) |
| `excludedChannels` | *(Roaming only)* Channels the roamer should ignore |

### 2. Add Tokens to `.env`

```env
LOBBY_BOT_TOKEN=token_for_lobby_bot
ROAMER_BOT_TOKEN=token_for_roamer_bot
DEEPGRAM_API_KEY_DISCORD=shared_deepgram_key
```

### 3. Launch the Fleet

```bash
npm run start:fleet
```

---

## 🧱 Architecture

```
src/
├── core/
│   ├── bootstrap.js            # Single-instance entry point & lifecycle
│   ├── fleet-launcher.js       # Multi-instance orchestrator
│   ├── settings.js             # Environment parser & config loader
│   └── log-writer.js           # Thread-safe console & file logger
│
├── audio/
│   ├── pcm-processing.js       # Stereo→mono downmix, WAV encoding, RMS
│   └── voice-activity.js       # State-machine VAD (preroll, hangover, energy)
│
├── speech/
│   └── recognition-client.js   # Deepgram REST API wrapper & result parser
│
├── storage/
│   ├── document-store.js       # MongoDB upsert for finalized sessions
│   └── cloud-drive.js          # Google Drive auth & file upload sync
│
├── recording/
│   ├── capture-session.js      # Incremental file I/O & session tracking
│   ├── channel-recorder.js     # Voice event hooks & speaker buffer flusher
│   └── guild-coordinator.js    # Roaming/static channel reconciliation
│
├── interaction/
│   └── prefix-commands.js      # !record, !stop, !info, !dump, !download, !guide
│
└── health/
    └── status-server.js        # HTTP /health & /ready endpoints
```

### Data Flow

```
Discord Voice Channel
        │
        ▼
  Opus Stream (per user)
        │
        ▼
  PCM Decode + Stereo→Mono Downmix
        │
        ▼
  Voice Activity Detector (VAD)
   ┌────┴────┐
   │ Silence │ → Dropped (saves API cost)
   │ Speech  │ → Buffer accumulates
   └────┬────┘
        │ (periodic flush / user leaves)
        ▼
  WAV Encode → Deepgram Nova-3 API
        │
        ▼
  Speaker-tagged transcript segment
        │
   ┌────┼──────────────┐
   ▼    ▼              ▼
 Local  MongoDB     Google Drive
 Files  (optional)  (optional)
   │
   ▼
 Discord #transcriptions embed
```

---

## 🐳 Production Deployment

### Systemd Service (Linux / VPS)

```ini
# /etc/systemd/system/discribe.service
[Unit]
Description=DiScribe – Discord Voice Transcription
After=network.target

[Service]
Type=simple
User=node
WorkingDirectory=/opt/discribe
ExecStart=/usr/bin/node src/core/bootstrap.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now discribe
sudo systemctl status discribe
```

### Docker

```bash
docker build -t discribe .
docker run -d \
  --name discribe \
  --env-file .env \
  -p 5001:5001 \
  --restart unless-stopped \
  discribe
```

### Health Checks

DiScribe exposes HTTP endpoints for monitoring:

| Endpoint | Description |
|:---------|:-----------|
| `GET /health` | Returns `200 OK` if the process is alive |
| `GET /ready` | Returns `200 OK` when the Discord client is connected and ready |

---

## 🤝 Contributing

DiScribe is **built in public** and open to contributions of all kinds — bug fixes, new integrations, documentation improvements, or audio pipeline optimizations.

```bash
# 1. Fork the repo on GitHub
# 2. Clone your fork
git clone https://github.com/<your-username>/DiScribe.git
cd DiScribe

# 3. Create a feature branch
git checkout -b feature/my-awesome-feature

# 4. Make your changes, then commit
git commit -m "feat: add awesome feature"

# 5. Push and open a Pull Request
git push origin feature/my-awesome-feature
```

We follow [Conventional Commits](https://www.conventionalcommits.org/) for all code submissions.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE) — free for personal and commercial use.

---

## ⭐ Support the Project

If DiScribe saves you time, money, or meetings — **give it a star!**

<p align="center">
  <a href="https://github.com/ImaduddeenKhan/DiScribe/stargazers">
    <img src="https://img.shields.io/github/stars/ImaduddeenKhan/DiScribe?style=for-the-badge&color=F39C12&label=Stars" alt="GitHub Stars" />
  </a>
</p>

<p align="center">
  <sub>Built with ❤️ by <a href="https://github.com/ImaduddeenKhan">Imadudeen Khan</a></sub>
</p>
