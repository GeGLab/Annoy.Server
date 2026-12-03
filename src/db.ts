import { mkdirSync,chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { config } from "./config.ts";
import { databaseFile } from "./db-file.ts";

mkdirSync(config.dataDir, { recursive: true,mode:0o700 });

const file = databaseFile(config.dataDir);
export const db = new DatabaseSync(file);
// Old databases still carry the MLS-era triggers that call this until removeServerCrypto drops them.
db.function("annoy_legacy_source_write",()=>1);
if(process.platform!=="win32")chmodSync(file,0o600);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS servers (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nick      TEXT,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (server_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_by_user ON members(user_id);
CREATE INDEX IF NOT EXISTS members_by_user_joined_server ON members(user_id, joined_at, server_id);

CREATE TABLE IF NOT EXISTS roles (
  id          TEXT PRIMARY KEY,
  server_id   TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  color       TEXT,
  permissions INTEGER NOT NULL,
  position    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS member_roles (
  server_id TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  role_id   TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (server_id, user_id, role_id),
  FOREIGN KEY (server_id, user_id) REFERENCES members(server_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS channels (
  id         TEXT PRIMARY KEY,
  server_id  TEXT REFERENCES servers(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  name       TEXT NOT NULL,
  topic      TEXT NOT NULL DEFAULT '',
  parent_id  TEXT REFERENCES channels(id) ON DELETE SET NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS channels_by_server ON channels(server_id);

CREATE TABLE IF NOT EXISTS overwrites (
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  target_id   TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('role', 'member')),
  allow       INTEGER NOT NULL,
  deny        INTEGER NOT NULL,
  PRIMARY KEY (channel_id, target_id)
);

CREATE TABLE IF NOT EXISTS dm_recipients (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS dm_by_user ON dm_recipients(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id                TEXT PRIMARY KEY,
  channel_id        TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id         TEXT NOT NULL REFERENCES users(id),
  content           TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  edited_at         TEXT,
  reply_to_id       TEXT,
  mention_ids       TEXT NOT NULL DEFAULT '[]',
  mentions_everyone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_by_channel ON messages(channel_id, id);
CREATE INDEX IF NOT EXISTS messages_by_channel_created ON messages(channel_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS attachments (
  id           TEXT PRIMARY KEY,
  message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename     TEXT NOT NULL,
  size         INTEGER NOT NULL,
  content_type TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_by_message ON attachments(message_id);
CREATE INDEX IF NOT EXISTS attachments_by_filename ON attachments(filename COLLATE NOCASE, message_id, id);
CREATE INDEX IF NOT EXISTS attachments_by_size ON attachments(size DESC, message_id, id);

CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  server_id  TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  creator_id TEXT NOT NULL REFERENCES users(id),
  uses       INTEGER NOT NULL DEFAULT 0,
  max_uses   INTEGER,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bans (
  server_id  TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (server_id, user_id)
);

-- One row per direction: requester sees 'outgoing', target sees 'incoming',
-- both rows become 'friend' on acceptance.
CREATE TABLE IF NOT EXISTS relationships (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  other_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status   TEXT NOT NULL CHECK (status IN ('friend', 'incoming', 'outgoing')),
  PRIMARY KEY (user_id, other_id)
);
`);

// Additive migrations for databases created by earlier versions.
db.exec(`CREATE TABLE IF NOT EXISTS steam_connections (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  steam_id TEXT NOT NULL UNIQUE,
  connected_at TEXT NOT NULL
)`);
const steamColumns = (db.prepare("PRAGMA table_info(steam_connections)").all() as { name: string }[]).map((c) => c.name);
if (!steamColumns.includes("persona_name")) db.exec("ALTER TABLE steam_connections ADD COLUMN persona_name TEXT");
if (!steamColumns.includes("persona_checked_at")) db.exec("ALTER TABLE steam_connections ADD COLUMN persona_checked_at INTEGER NOT NULL DEFAULT 0");
const userColumns = (db.prepare("PRAGMA table_info(users)").all() as { name: string }[]).map((c) => c.name);
if (!userColumns.includes("imported_from")) {
  // "discord:<snowflake>" for authors recreated by the importer; they cannot log in.
  db.exec("ALTER TABLE users ADD COLUMN imported_from TEXT");
}
if (!userColumns.includes("discord_id")) db.exec("ALTER TABLE users ADD COLUMN discord_id TEXT");
if (!userColumns.includes("bio")) db.exec("ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT ''");
const relationshipColumns = (db.prepare("PRAGMA table_info(relationships)").all() as { name: string }[]).map((c) => c.name);
if (!relationshipColumns.includes("nickname")) db.exec("ALTER TABLE relationships ADD COLUMN nickname TEXT NOT NULL DEFAULT ''");
if (!userColumns.includes("avatar_url")) db.exec("ALTER TABLE users ADD COLUMN avatar_url TEXT");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_imported_from ON users(imported_from) WHERE imported_from IS NOT NULL");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_discord_id ON users(discord_id) WHERE discord_id IS NOT NULL");
if (!userColumns.includes("is_admin")) db.exec("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0");
if (!userColumns.includes("banned_at")) db.exec("ALTER TABLE users ADD COLUMN banned_at TEXT");
if (!userColumns.includes("ban_reason")) db.exec("ALTER TABLE users ADD COLUMN ban_reason TEXT NOT NULL DEFAULT ''");
// Annoy Global (item 1.8): this server's identity for an Annoy account, an Ed25519
// public key unique to this server. Not the account's global ID, which no server sees.
if (!userColumns.includes("global_id")) db.exec("ALTER TABLE users ADD COLUMN global_id TEXT");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_global_id ON users(global_id) WHERE global_id IS NOT NULL");
// Annoy Global public ID (decided 2026-11-01): links an account to an existing user here.
if (!userColumns.includes("global_public_id")) db.exec("ALTER TABLE users ADD COLUMN global_public_id TEXT");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_global_public_id ON users(global_public_id) WHERE global_public_id IS NOT NULL");
// Each server's own stickers (files in stickers/, see stickers.ts).
db.exec(`CREATE TABLE IF NOT EXISTS server_stickers (
  id         TEXT PRIMARY KEY,
  server_id  TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
)`);
db.exec("CREATE INDEX IF NOT EXISTS server_stickers_server ON server_stickers(server_id, created_at)");
// NULL: the default limit (stickers.ts). A per-server value allows larger packs later.
const serverColumns = (db.prepare("PRAGMA table_info(servers)").all() as { name: string }[]).map((c) => c.name);
if (!serverColumns.includes("sticker_limit")) db.exec("ALTER TABLE servers ADD COLUMN sticker_limit INTEGER");
db.exec(`CREATE TABLE IF NOT EXISTS global_spent_tokens (
  hash     TEXT PRIMARY KEY,
  kid      TEXT NOT NULL,
  spent_at TEXT NOT NULL
)`);

db.exec(`
CREATE TABLE IF NOT EXISTS instance_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Invites to create an account on this instance (distinct from server invites).
CREATE TABLE IF NOT EXISTS signup_invites (
  code       TEXT PRIMARY KEY,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  uses       INTEGER NOT NULL DEFAULT 0,
  max_uses   INTEGER,
  expires_at TEXT,
  created_at TEXT NOT NULL
);
`);

// v0.7 added channel types (files, code, theater, song) and temporary rooms. The type
// CHECK of older databases is dropped by rebuilding the table, as SQLite cannot alter it.
const channelsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channels'").get() as { sql: string }).sql;
if (channelsSql.includes("CHECK (type IN")) {
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE channels_v7 (
      id         TEXT PRIMARY KEY,
      server_id  TEXT REFERENCES servers(id) ON DELETE CASCADE,
      type       TEXT NOT NULL,
      name       TEXT NOT NULL,
      topic      TEXT NOT NULL DEFAULT '',
      parent_id  TEXT REFERENCES channels(id) ON DELETE SET NULL,
      position   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`);
    db.exec("INSERT INTO channels_v7 (id, server_id, type, name, topic, parent_id, position, created_at) SELECT id, server_id, type, name, topic, parent_id, position, created_at FROM channels");
    db.exec("DROP TABLE channels");
    db.exec("ALTER TABLE channels_v7 RENAME TO channels");
    db.exec("CREATE INDEX IF NOT EXISTS channels_by_server ON channels(server_id)");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}
const channelColumns = (db.prepare("PRAGMA table_info(channels)").all() as { name: string }[]).map((c) => c.name);
// Set while a temporary room has never had anyone in it; cleared on the first join.
if (!channelColumns.includes("temporary")) db.exec("ALTER TABLE channels ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0");
if (!channelColumns.includes("created_by")) db.exec("ALTER TABLE channels ADD COLUMN created_by TEXT");
if (!channelColumns.includes("temp_used")) db.exec("ALTER TABLE channels ADD COLUMN temp_used INTEGER NOT NULL DEFAULT 0");
// Lifetime of new messages chosen by the server admins; clients seal it into each message. NULL: permanent.
// Placeholders of deleted accounts from older versions kept their Global link; release it.
db.exec("UPDATE users SET global_id = NULL WHERE username LIKE 'deleted.%' AND global_id IS NOT NULL");
if (!channelColumns.includes("message_ttl_ms")) db.exec("ALTER TABLE channels ADD COLUMN message_ttl_ms INTEGER");
// Categories that take only text or only voice rooms; NULL is mixed.
if (!channelColumns.includes("category_kind")) db.exec("ALTER TABLE channels ADD COLUMN category_kind TEXT");
if (!channelColumns.includes("torrent_network")) db.exec("ALTER TABLE channels ADD COLUMN torrent_network TEXT");
db.exec(`CREATE TABLE IF NOT EXISTS torrents (
  id            TEXT PRIMARY KEY,
  channel_id    TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
  added_at      TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  name          TEXT NOT NULL,
  info_hash     TEXT,
  info_hash_v2  TEXT,
  trackers      TEXT NOT NULL,
  size          INTEGER,
  file_count    INTEGER,
  meta          TEXT,
  sensitive     INTEGER NOT NULL DEFAULT 0,
  meta_tries    INTEGER NOT NULL DEFAULT 0,
  seeders       INTEGER,
  leechers      INTEGER,
  completed     INTEGER,
  checked_at    INTEGER,
  scraped_at    INTEGER NOT NULL DEFAULT 0
)`);
db.exec("CREATE INDEX IF NOT EXISTS torrents_by_channel ON torrents(channel_id)");
// Apart from the list: file names and the .torrent itself can be megabytes.
db.exec(`CREATE TABLE IF NOT EXISTS torrent_data (
  torrent_id TEXT PRIMARY KEY REFERENCES torrents(id) ON DELETE CASCADE,
  files      TEXT NOT NULL,
  file       BLOB
)`);
db.exec(`CREATE TABLE IF NOT EXISTS playback (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  state      TEXT NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS code_repos (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  linked_by  TEXT,
  linked_at  TEXT NOT NULL
)`);

// v0.2 added the STREAM permission; existing @everyone roles that could speak may also stream.
if (!db.prepare("SELECT 1 FROM instance_settings WHERE key = 'migration.stream_permission'").get()) {
  db.exec("UPDATE roles SET permissions = permissions | 32768 WHERE id = server_id AND (permissions & 64) != 0");
  db.prepare("INSERT INTO instance_settings (key, value) VALUES ('migration.stream_permission', 'done')").run();
}
// 0.14 added torrent rooms: public until someone changes it, so every @everyone sees and adds (decided 2026-12-03).
if (!db.prepare("SELECT 1 FROM instance_settings WHERE key = 'migration.torrent_permissions'").get()) {
  db.exec(`UPDATE roles SET permissions = permissions | ${(1 << 18) | (1 << 19)} WHERE id = server_id`);
  db.prepare("INSERT INTO instance_settings (key, value) VALUES ('migration.torrent_permissions', 'done')").run();
}

type Row = Record<string, SQLInputValue>;
// External-content FTS keeps storage compact; triggers cover edits, imports and deletion.
const hasSearch = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='messages_search'").get();
db.exec(`
CREATE VIRTUAL TABLE IF NOT EXISTS messages_search USING fts5(content, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS messages_search_insert AFTER INSERT ON messages BEGIN INSERT INTO messages_search(rowid,content) VALUES(new.rowid,new.content); END;
CREATE TRIGGER IF NOT EXISTS messages_search_delete AFTER DELETE ON messages BEGIN INSERT INTO messages_search(messages_search,rowid,content) VALUES('delete',old.rowid,old.content); END;
CREATE TRIGGER IF NOT EXISTS messages_search_update AFTER UPDATE OF content ON messages BEGIN INSERT INTO messages_search(messages_search,rowid,content) VALUES('delete',old.rowid,old.content); INSERT INTO messages_search(rowid,content) VALUES(new.rowid,new.content); END;
`);
if (!hasSearch) db.exec("INSERT INTO messages_search(messages_search) VALUES('rebuild')");

export function one<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function run(sql: string, ...params: SQLInputValue[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}

export function tx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export const now = () => new Date().toISOString();

// Social media extensions, additive for existing installations.
if (!(db.prepare("PRAGMA table_info(servers)").all() as {name: string}[]).some((column) => column.name === "icon_url")) db.exec("ALTER TABLE servers ADD COLUMN icon_url TEXT");
// The cover at the top of the channel list (a fixed image, never animated).
if (!(db.prepare("PRAGMA table_info(servers)").all() as {name: string}[]).some((column) => column.name === "banner_url")) db.exec("ALTER TABLE servers ADD COLUMN banner_url TEXT");
db.exec(`CREATE TABLE IF NOT EXISTS message_reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  PRIMARY KEY(message_id, user_id, emoji)
)`);

// Authentication methods are exclusive. Legacy sessions can prove migration
// ownership, but cannot continue accessing ordinary API or gateway resources.
if (!(db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).some((c) => c.name === "account_mode")) {
  db.exec("ALTER TABLE sessions ADD COLUMN account_mode TEXT NOT NULL DEFAULT 'migration'");
}
db.exec(`CREATE TABLE IF NOT EXISTS account_recovery (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL
)`);

// Existing tokens deliberately have no expiration and must authenticate again.
if (!(db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).some(c => c.name === "expires_at")) {
  db.exec("ALTER TABLE sessions ADD COLUMN expires_at TEXT");
}

db.exec(`CREATE TABLE IF NOT EXISTS channel_read_states (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(channel_id, user_id)
);
CREATE TABLE IF NOT EXISTS pinned_messages (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  pinned_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pinned_at TEXT NOT NULL,
  PRIMARY KEY(channel_id, message_id)
);`);
db.exec(`CREATE TABLE IF NOT EXISTS profile_fields (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'self' CHECK(audience IN ('self','friends','community')),
  PRIMARY KEY(user_id,kind)
);
CREATE TABLE IF NOT EXISTS profile_privacy (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  history_enabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS activity_history (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_key TEXT NOT NULL,
  device_id TEXT,
  activity_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ended_at TEXT,
  completed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS activity_history_by_user ON activity_history(user_id,completed,last_seen_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS activity_history_active ON activity_history(user_id,connection_key,activity_key) WHERE completed=0;
`);

// Store integrations installed per server; the API key stays in this database only.
db.exec(`CREATE TABLE IF NOT EXISTS server_integrations (
  server_id      TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  integration_id TEXT NOT NULL,
  manifest       TEXT NOT NULL,
  api_key        TEXT,
  settings       TEXT NOT NULL DEFAULT '{}',
  installed_by   TEXT NOT NULL,
  installed_at   TEXT NOT NULL,
  refreshed_at   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (server_id, integration_id)
)`);
if (!(db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).some((c) => c.name === "integration")) db.exec("ALTER TABLE messages ADD COLUMN integration TEXT");

// Link cards (link-previews.ts). The key is the link's SHA-256; data is null when the site gave nothing.
if (!(db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).some((c) => c.name === "previews_off")) db.exec("ALTER TABLE messages ADD COLUMN previews_off INTEGER NOT NULL DEFAULT 0");
db.exec("CREATE TABLE IF NOT EXISTS link_previews (key TEXT PRIMARY KEY, data TEXT, fetched_at INTEGER NOT NULL)");

// Profiles of Annoy accounts live only in usersannoy (decided 2026-11-26): the copy this server kept
// (name, photo, bio) and the server @username go. The username column keeps an internal key
// ("annoy.<id>") that never leaves the server. The photo files are removed at start (index.ts).
export const droppedAnnoyAvatars: string[] = [];
if (!db.prepare("SELECT 1 FROM instance_settings WHERE key = 'migration.annoy_profiles_out'").get()) {
  db.exec("BEGIN");
  try {
    for (const row of db.prepare("SELECT avatar_url FROM users WHERE global_id IS NOT NULL AND avatar_url IS NOT NULL").all() as { avatar_url: string }[]) droppedAnnoyAvatars.push(row.avatar_url);
    db.prepare("UPDATE users SET display_name = '', bio = '', avatar_url = NULL, username = 'annoy.' || id WHERE global_id IS NOT NULL AND username NOT LIKE 'deleted.%'").run();
    db.prepare("INSERT INTO instance_settings (key, value) VALUES ('migration.annoy_profiles_out', 'done')").run();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Reports of shared files and torrents (reports.ts, decided 2026-12-03). item_id is an attachment id
// (kind 'file') or a torrent id (kind 'torrent'); rows of items that are gone are swept by reports.ts.
if (!(db.prepare("PRAGMA table_info(servers)").all() as { name: string }[]).some((c) => c.name === "report_threshold")) db.exec("ALTER TABLE servers ADD COLUMN report_threshold INTEGER");
db.exec(`CREATE TABLE IF NOT EXISTS content_reports (
  server_id   TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  details     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  PRIMARY KEY (kind, item_id, reporter_id)
)`);
db.exec("CREATE INDEX IF NOT EXISTS content_reports_by_server ON content_reports(server_id, created_at)");
