<div align="center">

# Annoy Server

**Self-hosted voice and text chat. Host it like TeamSpeak, use it like Discord.**

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-7b61ff.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-%E2%89%A524.7-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![Docker](https://img.shields.io/badge/docker-ready-2496ed?logo=docker&logoColor=white)

**English** · [Português (Brasil)](README.pt-BR.md)

[Features](#features) · [Quick start](#quick-start) · [Configuration](#configuration) · [Discord integration](#discord-integration) · [API](#architecture) · [Client](https://github.com/GeGLab/annoy-client)

<img src="docs/screenshots/chat-and-voice.png" alt="Annoy: text channels, voice channel with connected members, member list with roles" width="860">

<sub>Screenshots show the English labels planned for localization; the current client UI is in Portuguese (pt-BR).</sub>

</div>

## Why Annoy?

Your community's chat should run on hardware you control. Annoy is a single
process you start on a home server, VPS or Raspberry-class machine. It has no
cloud account, telemetry or external database. You point the
[desktop client](https://github.com/GeGLab/annoy-client) at its
address and get the features people expect from Discord: servers, channels,
roles, voice, DMs and friends.

The client keeps the **official Discord one click away**, so you can move your
community gradually instead of all at once.

## Features

| Area | What you get |
| --- | --- |
| **Text** | Servers, categories, text channels, paginated history, edit/delete, replies, `@user` / `@everyone` mentions, Markdown, file attachments, typing indicators |
| **Voice and video** | Voice channels over WebRTC with camera and screen sharing, voice activity or push-to-talk, speaking indicators, server mute and disconnect. Built-in [mediasoup](https://mediasoup.org) SFU, or Cloudflare Realtime SFU for hosts behind CGNAT |
| **annoy-server admin** | `.env` flags for sign-up and limits; the `annoy-admin` command for sign-up invites, account suspension and deletion, server removal and updates |
| **Permissions** | Role hierarchy, 15 permissions, per-channel allow/inherit/deny overwrites for roles and members, invites with expiry and use limits, kick and ban |
| **Social** | Friends (requests and accept), presence, direct messages |
| **Discord import** | Copy channels, categories, roles and permission overwrites from a Discord server. You choose exactly what comes over |
| **Sign in with Discord** | Official OAuth2 (`identify`), pulling username, display name and avatar. Imported message authors are claimed automatically |
| **Ops** | One process, SQLite storage, single UDP/TCP media port, Docker image, no external services |

## Quick start

> **Only the host runs this.** One person sets up the server, once. Everyone
> else just installs the [client](https://github.com/GeGLab/annoy-client)
> and joins with the server address and an invite code, like a TeamSpeak server.

### Docker (recommended)

```bash
git clone https://github.com/GeGLab/annoy-server.git
cd annoy-server
cp .env.example .env   # set ANNOY_ANNOUNCED_IP to your public IP (and LAN IP)
docker compose up -d
```

This pulls the published image `ghcr.io/geglab/annoy-server`. Pin a
version with `ANNOY_VERSION=0.9.0`, or build from source with
`docker compose up -d --build` for a cold installation. For a running Compose
instance, use the maintenance commands below instead of recreating its services.
Without Compose:

```bash
docker run -d --name annoy --restart unless-stopped \
  -p 8787:8787 -p 40000:40000/udp -p 40000:40000/tcp \
  -e ANNOY_ANNOUNCED_IP=203.0.113.10 -v annoy-data:/data \
  ghcr.io/geglab/annoy-server:latest
```

**Updates:** `./scripts/annoy-admin.sh update apply` requests a verified smooth
swap; `./scripts/annoy-admin.sh restart` applies saved `.env` settings through the
same flow. `ANNOY_AUTO_UPDATE=on` enables automatic checks. The proxy keeps its
existing sockets. The updater checks the candidate's health and exact version,
activates its HTTP API, and keeps existing gateway/voice/media sessions on the
previous process until they end naturally. Only an acknowledged empty gateway
can be retired. Another swap is refused while both slots are occupied; there is
no timeout that forces users out. Unsupported transitions fail without stopping
the running server. See [live updates](docs/operations/LIVE-UPDATES.md). With the
built-in backend, open `40000-40003` (UDP and TCP).

The updater follows the newest image of `ANNOY_VERSION` (`latest` takes every
release of the main line, which is alpha for now, e.g. `0.10.0-alpha.1`; `0.7`
only 0.7.x stable fixes). `nightly` and `unstable` exist for test builds but
are not launched yet (docs/releases/CHANNELS.md). With automatic updates on, it checks every 6
hours (`ANNOY_UPDATE_INTERVAL_HOURS`). It needs the Docker socket to start and
retire unused server containers. Use the CLI or dashboard for maintenance;
`compose down`, `compose restart` and recreating traffic services cannot preserve
existing sockets. Install maintenance scripts only from a published, validated
release. Older layouts without compatible handoff need a separately planned
offline migration; the updater must not force that migration while users are connected.

Replace `203.0.113.10` with the address clients use to reach the machine: your
LAN IP for home use, or the public IP on the internet. Open these ports:

| Port | Protocol | Purpose |
| --- | --- | --- |
| `8787` | TCP | REST API and WebSocket gateway |
| `40000-40003` | **UDP and TCP** | Voice media (two slots, for updates without downtime) |

**Upgrading older installations:** use `ANNOY_*` environment variables in
`.env` and the current repository remote. Updating repository files does not
apply the running server's configuration. Compatible installations use
`./scripts/annoy-admin.sh restart` or `update apply`; an incompatible legacy
layout requires the services to be offline before migration.

Since 0.10 the data volume is `annoy-data` (it was `distopic-data`) and the
database file is `annoy.db` (the server renames `distopic.db` on start). Copy the
old volume only when the services are already offline, before the first start
with the new compose file. This is an offline migration, not a live update.
`<project>` is the compose project name (`docker volume ls`):

```bash
# Prerequisite: all instance services are already stopped.
docker volume create <project>_annoy-data
docker run --rm -v <project>_distopic-data:/from:ro -v <project>_annoy-data:/to alpine cp -a /from/. /to/
docker compose up -d
```

### From source

Requires Node.js 24.7 or newer.

```bash
npm install
npm run dev      # watch mode
npm start        # production
```

Then open the [Annoy client](https://github.com/GeGLab/annoy-client),
choose **Conectar a um servidor Annoy** (Connect to an Annoy server), type the address (port `8787` is the
default) and create an account. The first person creates a server and shares
an invite.

## Configuration

All settings are environment variables. See [`.env.example`](.env.example).

| Variable | Default | Description |
| --- | --- | --- |
| `ANNOY_NAME` | `Annoy` | Instance name shown in the client |
| `ANNOY_HOST` | `0.0.0.0` | Bind address |
| `ANNOY_PORT` | `8787` | API and gateway port |
| `ANNOY_VOICE_PORT` | `40000` | Voice media port (UDP and TCP) |
| `ANNOY_ACCOUNT_MODE` | `global` | Exclusive login policy: `global` or `local`. Restart to migrate; see [account migration](docs/account-migration.md). With `global`, friends, DMs, status and direct calls live in the Annoy cloud, not on this server: the old routes answer 410 and, on the first start, the DMs and friend lists this server held are deleted once. `local` keeps them on the server. |
| `ANNOY_GLOBAL` | removed | Remove this legacy flag and configure `ANNOY_ACCOUNT_MODE` explicitly. |
| `ANNOY_GLOBAL_URL` | `https://global.geg.dev.br` | Annoy Accounts API |
| `ANNOY_MIN_CLIENT_VERSION` | `0.13.3-alpha.1` | Oldest client version accepted. Older clients are asked to update; newer ones keep working |
| `ANNOY_TRUSTED_PROXIES` | (empty) | Comma-separated IPs/CIDRs of your TLS proxies, trusted for the real client IP |
| `ANNOY_TORRENT_PROXY` / `ANNOY_TORRENT_INTERFACE` | (empty) | SOCKS5 proxy or VPN interface for torrent rooms. Set one at most. See [torrent rooms](docs/torrents.md) |
| `ANNOY_ANNOUNCED_IP` | default-route IP | Voice addresses for clients, comma-separated: **public IP first, LAN IP second** (each gets its own port: 40000, 40001…). Required in Docker |
| `ANNOY_VOICE_BACKEND` | `builtin` | `cloudflare` routes voice and video through Cloudflare Realtime SFU (for CGNAT, see below) |
| `ANNOY_CF_SFU_APP_ID` / `_TOKEN` | (empty) | Cloudflare Realtime SFU app credentials, used with `ANNOY_VOICE_BACKEND=cloudflare` |
| `ANNOY_REGISTRATION` | `invite` | Sign-up mode: `open`, `invite` or `closed` |
| `ANNOY_ADMIN` | (empty) | Username (local accounts) or Annoy ID (Annoy accounts) that administers the annoy-server (exempt from the limits below). Otherwise the first account |
| `ANNOY_MAX_SERVERS_PER_USER` | unlimited | Limit of servers per account |
| `ANNOY_MAX_UPLOAD_MB` | `25` | Maximum size per attachment |
| `ANNOY_AUTO_UPDATE` | `off` | `on` updates the server automatically (Docker, with the `updater` service) |
| `ANNOY_DISCORD_CLIENT_ID` | (empty) | Enables "Sign in with Discord" (with the secret) |
| `ANNOY_DISCORD_CLIENT_SECRET` | (empty) | Discord OAuth2 client secret |
| `ANNOY_PUBLIC_URL` | request origin | Public origin for OAuth redirects behind a proxy |
| `ANNOY_STEAM_API_KEY` | (empty) | Optional online Steam game lookup; OpenID linking and local detection work without it ([setup](docs/steam.md)) |

The API listens on HTTP behind a TLS reverse proxy (Caddy, nginx, Cloudflare
Tunnel). Remote connections, including LAN clients, require HTTPS/WSS; only
loopback development permits HTTP. Configure trusted proxy addresses explicitly
and connect to the final `https://your.domain` origin: credential requests reject
redirects. DTLS-SRTP protects transport; voice through an SFU is not end-to-end encrypted.

**Backups:** use the dashboard online snapshot while the server is running.
Copy `ANNOY_DATA_DIR` directly only while the instance is already offline; it
holds `annoy.db` (SQLite, WAL mode) and `uploads/`.

## annoy-server administration

The annoy-server (this program) is administered from its host, never from the
app. Inside the app, "servidor" means a community on this annoy-server, and
its settings live in that server's own settings.

- **Settings** are the flags in `.env` (table above): sign-up mode, limits,
  admin account, automatic updates. Save changes and request a smooth swap with
  `./scripts/annoy-admin.sh restart` or Apply configuration in the host dashboard.
  Values chosen in the app panel of 0.9 and earlier are ignored (the log says so).
- **Actions** run with `annoy-admin` on the host, in the folder with
  `docker-compose.yml` (outside Docker: `npm run admin -- <command>`):

  ```bash
  ./scripts/annoy-admin.sh status
  ./scripts/annoy-admin.sh invite create --uses 5 --hours 48   # prints the code
  ./scripts/annoy-admin.sh invite list | invite revoke <code>
  ./scripts/annoy-admin.sh user list [search]
  ./scripts/annoy-admin.sh user ban <username> [reason] | user unban <username>
  ./scripts/annoy-admin.sh user delete <username> --yes
  ./scripts/annoy-admin.sh server list | server delete <id> --yes
  ./scripts/annoy-admin.sh update status | update apply
  ```

  The command talks to the running server over 127.0.0.1 with the token in
  `ANNOY_DATA_DIR/admin.token`, so a ban or a deletion disconnects people at
  once. The routes refuse anything that arrives through a proxy.

Privacy defaults: request logs never store client IP addresses, and every user
can delete their own account (optionally with all their messages).

**About data protection:** the person hosting an instance is responsible for
the data on it, not the authors of this software. A private instance for
friends, with no commercial purpose, is the simplest case. Opening one to the
public brings legal duties (in Brazil, the LGPD).

## Voice behind CGNAT

Text and the API work through any HTTP proxy or tunnel, but voice and video
use WebRTC, which needs a reachable UDP/TCP port. Pick one:

- **Public IP, or a LAN only:** set `ANNOY_ANNOUNCED_IP=<public>,<lan>` and
  forward port `40000` (UDP and TCP) to the host. Friends outside use the
  public address, people at home use the LAN one.
- **CGNAT or no port forwarding (e.g. behind a Cloudflare Tunnel):** use
  Cloudflare Realtime SFU. Create an app in the Cloudflare dashboard under
  **Realtime → SFU**, then set:

  ```bash
  ANNOY_VOICE_BACKEND=cloudflare
  ANNOY_CF_SFU_APP_ID=<app id>
  ANNOY_CF_SFU_APP_TOKEN=<app token>
  ```

  Media then flows between each client and Cloudflare. This server still
  decides who may speak, stream and receive each track; the token never leaves
  it. Check Cloudflare's pricing page for the current free allowance.

  Cloudflare has no spending cap, so the server keeps its own monthly budget
  (`ANNOY_CF_SFU_MONTHLY_GB`, default `1000`; `0` turns it off). It
  estimates egress from the tracks each client receives, at their full
  bitrate. At 80% it pauses cameras and screen shares, at 95% it pauses voice
  until the next month. `annoy-admin status` shows the month's usage.

## Discord integration

Annoy never uses your personal Discord session. Both features below use
Discord's **official, documented APIs**, so they don't put accounts at risk.

### Importing a Discord server

<img src="docs/screenshots/discord-import.png" alt="Import wizard: pick channels, roles and options" width="720">

1. In the [Discord Developer Portal](https://discord.com/developers/applications),
   create an application, open **Bot** and copy the token.
2. In the client, open **+ → Importar do Discord** (the UI is in Portuguese for now) and paste the token. The wizard gives
   you an invite link that adds the bot with read-only access (View Channels).
3. Pick the server, then choose the channels, roles and per-channel
   permissions. Import into a new server or one you own.

What is preserved: channel order and categories, role names, colours and
hierarchy, and the permission mapping.

What is not: messages are never imported, because they belong to other people.
Discord members don't become accounts, so member-specific overwrites are skipped. Forums, threads, custom emoji and stickers are
not imported. The bot token is used only during the import and is never stored.

### Sign in with Discord

1. Use the same Developer Portal application. Under **OAuth2 → Redirects**, add
   `https://your.domain/api/auth/discord/callback`, matching the address clients
   connect to.
2. Set `ANNOY_DISCORD_CLIENT_ID` and `ANNOY_DISCORD_CLIENT_SECRET`.

Users get a **Sign in with Discord** button. Existing accounts can link Discord
in Settings, which also refreshes their name and avatar later. If someone's
messages were imported earlier, signing in makes those messages theirs.

## Architecture

```
packages/protocol   wire contract shared with the client: entities, gateway events, permissions
src/
  index.ts          Fastify bootstrap: REST under /api, WebSocket gateway at /gateway
  db.ts             SQLite schema (node:sqlite) and additive migrations
  perms.ts          permission resolution and role hierarchy (the authority)
  events.ts         connection registry and permission-aware event fan-out
  voice.ts          mediasoup SFU: one router per voice channel, single WebRTC port
  routes/           auth, servers, channels/messages, social, import, Discord auth
  discord/          Discord adapters: REST client, importer, OAuth2
```

The server is the single authority for permissions. The client runs the same
`computePermissions` from `packages/protocol`, but only to decide which controls
to show. The protocol package is owned by this repository. The client vendors a
copy and syncs it with `npm run sync:protocol`.

## Roadmap

- [ ] English UI and localization in the client
- [ ] Global push-to-talk hotkey in the client
- [x] Custom profile avatars ([API and deployment](docs/profile-media.md))
- [ ] Custom server icons
- [ ] API rate limiting
- [ ] Packaged client builds (AppImage, Windows, macOS)

## Contributing

Issues and pull requests are welcome. Before opening a PR, run:

```bash
npm run typecheck
```

Please describe behaviour changes and how you tested them, including real voice
tests when you touch `voice.ts`.

## License

[GNU AGPL-3.0](LICENSE) © Gustavo Cruz

## Security

Channel end-to-end encryption (OpenMLS, SFrame and device-bound sessions) was
removed after 0.9 (TODO item 3) and will come back designed per feature.
Channel messages travel over TLS and are stored as plain text. On the first
start, old encrypted messages are deleted. DMs of Annoy accounts stay
encrypted, in the Annoy cloud.
Changing authentication mode requires the explicit offline procedure in
[account migration](docs/account-migration.md); restarting never converts users.
