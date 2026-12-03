import { annoyName, annoyProfiles } from "./profiles.ts";
import { hiddenAmong } from "./report-state.ts";
import type {
  Attachment,
  CategoryKind,
  TorrentNetwork,
  Channel,
  ChannelType,
  DmChannel,
  Member,
  MemberPage,
  Message,
  Overwrite,
  Relationship,
  RelationshipStatus,
  Role,
  ServerSummary,
  ServerSummaryPage,
  User,
} from "@annoy/protocol";
import { all, one } from "./db.ts";
import { presenceOf } from "./presence.ts";

// Row shapes ---------------------------------------------------------------

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  bio: string;
  global_id: string | null;
  global_public_id: string | null;
}

const USER_COLS = "id, username, display_name, avatar_url, bio, global_id, global_public_id";
interface ServerRow {
  id: string;
  name: string;
  owner_id: string;
  icon_url: string | null;
  banner_url: string | null;
}
interface ChannelRow {
  id: string;
  server_id: string | null;
  type: ChannelType;
  name: string;
  topic: string;
  parent_id: string | null;
  position: number;
  temporary?: number;
  message_ttl_ms?: number | null;
  category_kind?: CategoryKind | null;
  torrent_network?: TorrentNetwork | null;
  created_by?: string | null;
}
interface OverwriteRow {
  channel_id: string;
  target_id: string;
  target_type: "role" | "member";
  allow: number;
  deny: number;
}
interface RoleRow {
  id: string;
  server_id: string;
  name: string;
  color: string | null;
  permissions: number;
  position: number;
}
export interface MessageRow {
  id: string;
  channel_id: string;
  author_id: string;
  content: string;
  created_at: string;
  edited_at: string | null;
  reply_to_id: string | null;
  mention_ids: string;
  mentions_everyone: number;
  integration?: string | null;
  previews_off?: number;
}
interface AttachmentRow {
  id: string;
  message_id: string;
  filename: string;
  size: number;
  content_type: string;
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

// Users ----------------------------------------------------------------------

/**
 * User and Profile are separate. Annoy accounts: only the ID and the Annoy ID go out; their
 * profile and @username live in usersannoy alone. Local accounts: the @username and the
 * server's profile for them.
 */
export const toUser = (r: UserRow): User =>
  r.global_id || r.global_public_id
    ? { id: r.id, annoyId: r.global_public_id }
    : { id: r.id, username: r.username, profile: { displayName: r.display_name, avatarUrl: r.avatar_url, bio: r.bio ?? "" } };

export function getUser(id: string): User | undefined {
  const row = one<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id = ?`, id);
  return row && toUser(row);
}

export function getUserByName(username: string): User | undefined {
  const row = one<UserRow>(`SELECT ${USER_COLS} FROM users WHERE username = ?`, username);
  return row && toUser(row);
}

export function getUsers(ids: readonly string[]): Map<string, User> {
  const out = new Map<string, User>();
  if (ids.length === 0) return out;
  const unique = [...new Set(ids)];
  for (const row of all<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id IN (${placeholders(unique.length)})`, ...unique)) {
    out.set(row.id, toUser(row));
  }
  return out;
}

// Servers ----------------------------------------------------------------------

const toServer = (r: ServerRow): ServerSummary => ({ id: r.id, name: r.name, ownerId: r.owner_id, iconUrl: r.icon_url ?? null, bannerUrl: r.banner_url ?? null });

export function getServer(id: string): ServerSummary | undefined {
  const row = one<ServerRow>("SELECT id, name, owner_id, icon_url, banner_url FROM servers WHERE id = ?", id);
  return row && toServer(row);
}

export function serversForUser(userId: string): ServerSummary[] {
  return all<ServerRow>(
    "SELECT s.id, s.name, s.owner_id, s.icon_url, s.banner_url FROM servers s JOIN members m ON m.server_id = s.id WHERE m.user_id = ? ORDER BY m.joined_at",
    userId,
  ).map(toServer);
}

export function serverSummariesPage(userId: string, limit: number, after: string | null, query = ""): ServerSummaryPage {
  let cursor: [string, string] | null = null;
  if (after) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") cursor = [parsed[0], parsed[1]];
    } catch { /* Invalid cursor starts at the first page. */ }
  }
  const term = query.trim();
  const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  const filter = term ? "AND s.name LIKE ? ESCAPE '\\' COLLATE NOCASE" : "";
  const params: (string | number)[] = [userId];
  if (term) params.push(pattern);
  const total = one<{ total: number }>(`SELECT COUNT(*) AS total FROM servers s JOIN members m ON m.server_id=s.id WHERE m.user_id=? ${filter}`, ...params)?.total ?? 0;
  const afterClause = cursor ? "AND (m.joined_at>? OR (m.joined_at=? AND s.id>?))" : "";
  const rows = all<ServerRow & { joined_at: string }>(
    `SELECT s.id, s.name, s.owner_id, s.icon_url, s.banner_url, m.joined_at FROM servers s JOIN members m ON m.server_id=s.id WHERE m.user_id=? ${filter} ${afterClause} ORDER BY m.joined_at, s.id LIMIT ?`,
    ...params, ...(cursor ? [cursor[0], cursor[0], cursor[1]] : []), limit + 1,
  );
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const last = rows.at(-1);
  return {
    servers: rows.map(toServer),
    nextCursor: hasMore && last ? Buffer.from(JSON.stringify([last.joined_at, last.id])).toString("base64url") : null,
    total,
  };
}

export function isMember(serverId: string, userId: string): boolean {
  return one("SELECT 1 AS x FROM members WHERE server_id = ? AND user_id = ?", serverId, userId) !== undefined;
}

export function memberIds(serverId: string): string[] {
  return all<{ user_id: string }>("SELECT user_id FROM members WHERE server_id = ?", serverId).map((r) => r.user_id);
}

export function memberRoleIds(serverId: string, userId: string): string[] {
  return all<{ role_id: string }>(
    "SELECT role_id FROM member_roles WHERE server_id = ? AND user_id = ?",
    serverId,
    userId,
  ).map((r) => r.role_id);
}

export function getMembers(serverId: string): Member[] {
  const rows = all<UserRow & { nick: string | null; joined_at: string }>(
    `SELECT u.id, u.username, u.display_name, u.avatar_url, u.bio, u.global_id, u.global_public_id, m.nick, m.joined_at
       FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.server_id = ? ORDER BY COALESCE(m.nick, u.display_name) COLLATE NOCASE`,
    serverId,
  );
  const roleMap = new Map<string, string[]>();
  for (const r of all<{ user_id: string; role_id: string }>("SELECT user_id, role_id FROM member_roles WHERE server_id = ?", serverId)) {
    const list = roleMap.get(r.user_id) ?? [];
    list.push(r.role_id);
    roleMap.set(r.user_id, list);
  }
  return rows.map((r) => ({
    user: toUser(r),
    nick: r.nick,
    roleIds: roleMap.get(r.id) ?? [],
    joinedAt: r.joined_at,
    presence: presenceOf(r.id),
  }));
}

/**
 * Bounded, stable member query for large communities, in visible-name order (server nickname, else
 * the profile name). Annoy accounts' names are read from usersannoy (this server keeps no copy);
 * local accounts use this server's profile. The cursor carries the last name and user ID.
 */
export async function getMembersPage(serverId: string, limit: number, after: string | null, query = ""): Promise<MemberPage> {
  let key: [string, string] | null = null;
  if (after) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") key = [parsed[0], parsed[1]];
    } catch { /* An invalid cursor starts at the first page. */ }
  }
  const rows = all<UserRow & { nick: string | null; joined_at: string }>(
    `SELECT u.id, u.username, u.display_name, u.avatar_url, u.bio, u.global_id, u.global_public_id, m.nick, m.joined_at
       FROM members m JOIN users u ON u.id=m.user_id WHERE m.server_id=?`,
    serverId,
  );
  const profiles = await annoyProfiles(rows.flatMap((r) => (r.global_public_id ? [r.global_public_id] : [])));
  const annoyAccount = (r: UserRow) => !!(r.global_id || r.global_public_id);
  const nameOf = (r: UserRow & { nick: string | null }) =>
    r.nick ?? (annoyAccount(r) ? (r.global_public_id ? annoyName(profiles.get(r.global_public_id), r.global_public_id) : "") : r.display_name);
  const term = query.trim().toLowerCase();
  const matching = term
    ? rows.filter((r) => {
        const profile = r.global_public_id ? profiles.get(r.global_public_id) : undefined;
        const handle = annoyAccount(r) ? profile?.username : r.username;
        return [nameOf(r), handle, r.nick].some((v) => v?.toLowerCase().includes(term));
      })
    : rows;
  const named = matching.map((r) => ({ r, name: nameOf(r), lower: nameOf(r).toLowerCase() })).sort((a, b) => a.lower.localeCompare(b.lower) || (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));
  const start = key ? named.findIndex((n) => n.lower > key![0].toLowerCase() || (n.lower === key![0].toLowerCase() && n.r.id > key![1])) : 0;
  const slice = start < 0 ? [] : named.slice(start, start + limit + 1);
  const hasMore = slice.length > limit;
  if (hasMore) slice.pop();
  const ids = slice.map((n) => n.r.id);
  const roleMap = new Map<string, string[]>();
  for (const role of ids.length ? all<{ user_id: string; role_id: string }>(`SELECT user_id, role_id FROM member_roles WHERE server_id=? AND user_id IN (${placeholders(ids.length)})`, serverId, ...ids) : []) {
    const list = roleMap.get(role.user_id) ?? [];
    list.push(role.role_id);
    roleMap.set(role.user_id, list);
  }
  const members = slice.map(({ r }) => ({ user: toUser(r), nick: r.nick, roleIds: roleMap.get(r.id) ?? [], joinedAt: r.joined_at, presence: presenceOf(r.id) }));
  const last = slice.at(-1);
  const nextCursor = hasMore && last ? Buffer.from(JSON.stringify([last.name, last.r.id])).toString("base64url") : null;
  return { members, nextCursor, total: matching.length };
}

export function getMember(serverId: string, userId: string): Member | undefined {
  const row = one<UserRow & { nick: string | null; joined_at: string }>(
    `SELECT u.id, u.username, u.display_name, u.avatar_url, u.bio, u.global_id, u.global_public_id, m.nick, m.joined_at
       FROM members m JOIN users u ON u.id=m.user_id WHERE m.server_id=? AND m.user_id=?`, serverId, userId,
  );
  if (!row) return undefined;
  const roleIds = all<{ role_id: string }>("SELECT role_id FROM member_roles WHERE server_id=? AND user_id=?", serverId, userId).map((item) => item.role_id);
  return { user: toUser(row), nick: row.nick, roleIds, joinedAt: row.joined_at, presence: presenceOf(userId) };
}

/** Users who share at least one server or a relationship with `userId`. */
export function audienceOf(userId: string): string[] {
  return all<{ id: string }>(
    `SELECT DISTINCT m2.user_id AS id FROM members m1 JOIN members m2 ON m2.server_id = m1.server_id WHERE m1.user_id = ?
     UNION SELECT other_id AS id FROM relationships WHERE user_id = ?
     UNION SELECT d2.user_id AS id FROM dm_recipients d1 JOIN dm_recipients d2 ON d2.channel_id = d1.channel_id WHERE d1.user_id = ?`,
    userId,
    userId,
    userId,
  ).map((r) => r.id);
}

// Roles ------------------------------------------------------------------------

const toRole = (r: RoleRow): Role => ({
  id: r.id,
  serverId: r.server_id,
  name: r.name,
  color: r.color,
  permissions: r.permissions,
  position: r.position,
});

export function getRoles(serverId: string): Role[] {
  return all<RoleRow>("SELECT * FROM roles WHERE server_id = ? ORDER BY position DESC", serverId).map(toRole);
}

export function getRole(id: string): Role | undefined {
  const row = one<RoleRow>("SELECT * FROM roles WHERE id = ?", id);
  return row && toRole(row);
}

// Channels -------------------------------------------------------------------

function overwritesFor(channelIds: readonly string[]): Map<string, Overwrite[]> {
  const out = new Map<string, Overwrite[]>();
  if (channelIds.length === 0) return out;
  for (const r of all<OverwriteRow>(`SELECT * FROM overwrites WHERE channel_id IN (${placeholders(channelIds.length)})`, ...channelIds)) {
    const list = out.get(r.channel_id) ?? [];
    list.push({ targetId: r.target_id, targetType: r.target_type, allow: r.allow, deny: r.deny });
    out.set(r.channel_id, list);
  }
  return out;
}

const toChannel = (r: ChannelRow, overwrites: Overwrite[]): Channel => ({
  id: r.id,
  serverId: r.server_id,
  type: r.type,
  name: r.name,
  topic: r.topic,
  parentId: r.parent_id,
  position: r.position,
  overwrites,
  ...(r.temporary ? { temporary: true } : {}),
  ...(r.message_ttl_ms ? { messageTtlMs: r.message_ttl_ms } : {}),
  ...(r.type === "category" && r.category_kind && r.category_kind !== "mixed" ? { categoryKind: r.category_kind } : {}),
  ...(r.type === "torrent" ? { torrentNetwork: r.torrent_network ?? "full", ...(r.created_by && { createdBy: r.created_by }) } : {}),
});

export function getChannel(id: string): Channel | undefined {
  const row = one<ChannelRow>("SELECT * FROM channels WHERE id = ?", id);
  return row && toChannel(row, overwritesFor([id]).get(id) ?? []);
}

export function getChannels(serverId: string): Channel[] {
  const rows = all<ChannelRow>("SELECT * FROM channels WHERE server_id = ? ORDER BY position, id", serverId);
  const ow = overwritesFor(rows.map((r) => r.id));
  return rows.map((r) => toChannel(r, ow.get(r.id) ?? []));
}

// DMs ------------------------------------------------------------------------

export function dmRecipientIds(channelId: string): string[] {
  return all<{ user_id: string }>("SELECT user_id FROM dm_recipients WHERE channel_id = ?", channelId).map((r) => r.user_id);
}

export function getDmChannel(channelId: string, viewerId: string): DmChannel | undefined {
  const ids = dmRecipientIds(channelId);
  if (!ids.includes(viewerId)) return undefined;
  const users = getUsers(ids.filter((id) => id !== viewerId));
  const last = one<{ id: string }>("SELECT MAX(id) AS id FROM messages WHERE channel_id = ?", channelId);
  return { id: channelId, recipients: [...users.values()], lastMessageId: last?.id ?? null };
}

export function dmChannelsForUser(userId: string): DmChannel[] {
  return all<{ channel_id: string }>("SELECT channel_id FROM dm_recipients WHERE user_id = ?", userId)
    .map((r) => getDmChannel(r.channel_id, userId))
    .filter((c): c is DmChannel => c !== undefined)
    .sort((a, b) => (b.lastMessageId ?? "").localeCompare(a.lastMessageId ?? ""));
}

export function findDm(a: string, b: string): string | undefined {
  return one<{ channel_id: string }>(
    `SELECT d1.channel_id FROM dm_recipients d1 JOIN dm_recipients d2 ON d2.channel_id = d1.channel_id
      WHERE d1.user_id = ? AND d2.user_id = ?
        AND (SELECT COUNT(*) FROM dm_recipients d3 WHERE d3.channel_id = d1.channel_id) = 2`,
    a,
    b,
  )?.channel_id;
}

// Messages -------------------------------------------------------------------

const toAttachment = (r: AttachmentRow): Attachment => ({
  id: r.id,
  filename: r.filename,
  size: r.size,
  contentType: r.content_type,
  url: `/api/uploads/${r.id}/${encodeURIComponent(r.filename)}`,
});

export function hydrate(rows: MessageRow[]): Message[] {
  if (rows.length === 0) return [];
  const users = getUsers(rows.map((r) => r.author_id));
  const ids = rows.map((r) => r.id);
  const atts = new Map<string, Attachment[]>();
  const attachmentRows = all<AttachmentRow>(`SELECT * FROM attachments WHERE message_id IN (${placeholders(ids.length)})`, ...ids);
  const hidden = hiddenAmong("file", attachmentRows.map((a) => a.id));
  for (const a of attachmentRows) {
    const list = atts.get(a.message_id) ?? [];
    list.push(hidden.has(a.id) ? { ...toAttachment(a), hidden: true } : toAttachment(a));
    atts.set(a.message_id, list);
  }
  const reactions = new Map<string, { emoji: string; userIds: string[] }[]>();
  for (const reaction of all<{message_id: string; user_id: string; emoji: string}>(`SELECT * FROM message_reactions WHERE message_id IN (${placeholders(ids.length)}) ORDER BY emoji, user_id`, ...ids)) {
    const groups = reactions.get(reaction.message_id) ?? [];
    let group = groups.find((item) => item.emoji === reaction.emoji);
    if (!group) { group = { emoji: reaction.emoji, userIds: [] }; groups.push(group); }
    group.userIds.push(reaction.user_id); reactions.set(reaction.message_id, groups);
  }
  return rows.map((r) => ({
    id: r.id,
    reactions: reactions.get(r.id) ?? [],
    channelId: r.channel_id,
    author: users.get(r.author_id) ?? { id: r.author_id, username: "unknown", displayName: "Usuário removido", avatarUrl: null },
    content: r.content,
    createdAt: r.created_at,
    editedAt: r.edited_at,
    replyToId: r.reply_to_id,
    attachments: atts.get(r.id) ?? [],
    mentionIds: JSON.parse(r.mention_ids) as string[],
    mentionsEveryone: r.mentions_everyone === 1,
    ...(r.integration && { integration: JSON.parse(r.integration) as Message["integration"] }),
    ...(r.previews_off === 1 && { previewsOff: true }),
  }));
}

export function getMessage(id: string): Message | undefined {
  return hydrate(all<MessageRow>("SELECT * FROM messages WHERE id = ?", id))[0];
}

export function getMessages(channelId: string, before: string | null, limit: number): Message[] {
  const rows = before
    ? all<MessageRow>("SELECT * FROM messages WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?", channelId, before, limit)
    : all<MessageRow>("SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?", channelId, limit);
  return hydrate(rows.reverse());
}

// Relationships --------------------------------------------------------------

export function getRelationships(userId: string): Relationship[] {
  // Only the nickname this user gave: a friend nickname is private to its author.
  const rows = all<{ other_id: string; status: RelationshipStatus; nickname: string }>(
    "SELECT other_id, status, nickname FROM relationships WHERE user_id = ?",
    userId,
  );
  const users = getUsers(rows.map((r) => r.other_id));
  return rows.flatMap((r) => {
    const user = users.get(r.other_id);
    return user ? [{ user, status: r.status, nickname: r.nickname ?? "" }] : [];
  });
}

export function relationshipStatus(userId: string, otherId: string): RelationshipStatus | undefined {
  return one<{ status: RelationshipStatus }>("SELECT status FROM relationships WHERE user_id = ? AND other_id = ?", userId, otherId)
    ?.status;
}
