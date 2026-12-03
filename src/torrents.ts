// Torrent rooms: members share .torrent files and magnet links, and this server reads what they
// describe. It never downloads or serves the content (decided 2026-12-03).
import { has, Permission, TORRENT_LIMITS, TORRENT_PRIVATE, type Channel, type Torrent, type TorrentFile, type TorrentFilePage, type TorrentPage } from "@annoy/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser } from "./auth.ts";
import { all, now, one, run, tx } from "./db.ts";
import { badRequest, conflict, forbidden, HttpError, notFound } from "./errors.ts";
import { sendToChannel } from "./events.ts";
import { newId } from "./ids.ts";
import { requireChannel } from "./perms.ts";
import { hiddenAmong, isHidden, notHiddenSql } from "./report-state.ts";
import { getChannel, getUser } from "./repo.ts";
import { serving } from "./slot.ts";
import { fetchMetadata } from "./torrents/metadata.ts";
import { buildMagnet, buildTorrentFile, hasPasskey, parseInfo, parseMagnet, parseTorrentFile, type Metainfo, type TorrentFileData } from "./torrents/metainfo.ts";
import { route } from "./torrents/route.ts";
import { scrape, type Stats } from "./torrents/trackers.ts";
import { parse, type Params } from "./validate.ts";

/** Seeders and leechers of every torrent, watched or not (decided 2026-12-03). */
const REFRESH_MS = 30 * 60_000;
const TRACKERS_ASKED = 10;
const TRACKER_MS = 30_000;
const TRACKERS_PARALLEL = 8;
const METADATA_PARALLEL = 3;
/** A magnet nobody answers for is tried on each refresh, for a day. */
const METADATA_TRIES = 48;
const PER_CHANNEL = 5000;
const PER_MINUTE = 20;
const FILES_PAGE = 500;

interface Row {
  id: string;
  channel_id: string;
  author_id: string | null;
  added_at: string;
  description: string;
  name: string;
  info_hash: string | null;
  info_hash_v2: string | null;
  trackers: string;
  size: number | null;
  file_count: number | null;
  meta: string | null;
  sensitive: number;
  meta_tries: number;
  seeders: number | null;
  leechers: number | null;
  completed: number | null;
  checked_at: number | null;
  has_file: number;
}
interface StoredMeta { pieceLength: number; pieceCount: number; private: boolean; createdBy: string | null; createdAt: string | null; comment: string | null }

const SELECT = "SELECT t.*, EXISTS(SELECT 1 FROM torrent_data d WHERE d.torrent_id = t.id AND d.file IS NOT NULL) AS has_file FROM torrents t";
const fetching = new Set<string>();

function toTorrent(r: Row): Torrent {
  const meta = r.meta ? (JSON.parse(r.meta) as StoredMeta) : null;
  const trackers = JSON.parse(r.trackers) as string[];
  return {
    id: r.id, channelId: r.channel_id, author: (r.author_id && getUser(r.author_id)) || null, addedAt: r.added_at, description: r.description,
    name: r.name, infoHash: r.info_hash, infoHashV2: r.info_hash_v2,
    magnet: buildMagnet({ infoHash: r.info_hash, infoHashV2: r.info_hash_v2, name: r.name, size: r.size, trackers }), trackers,
    size: r.size, fileCount: r.file_count,
    pieceLength: meta?.pieceLength ?? null, pieceCount: meta?.pieceCount ?? null, private: meta?.private ?? false,
    createdBy: meta?.createdBy ?? null, createdAt: meta?.createdAt ?? null, comment: meta?.comment ?? null,
    metadata: meta ? "ready" : fetching.has(r.id) ? "pending" : "missing",
    hasFile: !!r.has_file, seeders: r.seeders, leechers: r.leechers, completed: r.completed, checkedAt: r.checked_at ? new Date(r.checked_at).toISOString() : null,
  };
}

function changed(channelId: string): void {
  const channel = getChannel(channelId);
  if (channel) sendToChannel(channel, { t: "TORRENTS_UPDATE", d: { channelId } });
}

function torrentRoom(req: FastifyRequest, channelId: string): { userId: string; channel: Channel; perms: number } {
  const userId = requireUser(req);
  const { channel, perms } = requireChannel(channelId, userId);
  if (channel.type !== "torrent") throw badRequest("Este canal não é de torrents");
  return { userId, channel, perms };
}
function torrentRow(channel: Channel, id: string, perms?: number): Row {
  const row = one<Row>(`${SELECT} WHERE t.id = ? AND t.channel_id = ?`, id, channel.id);
  // A torrent hidden by reports is gone for everyone but the room's moderators.
  if (!row || (perms !== undefined && !has(perms, Permission.MANAGE_MESSAGES) && isHidden("torrent", row.id))) throw notFound("Torrent");
  return row;
}

const asked = new Map<string, { at: number; count: number }>();
function limit(userId: string): void {
  const time = Date.now();
  if (asked.size > 5000) for (const [id, b] of asked) if (time - b.at >= 60_000) asked.delete(id);
  const bucket = asked.get(userId);
  if (!bucket || time - bucket.at >= 60_000) asked.set(userId, { at: time, count: 1 });
  else if (++bucket.count > PER_MINUTE) throw new HttpError(429, "resource_limit", "Limite de torrents. Tente de novo em um minuto.");
}

// Adding ---------------------------------------------------------------------

const addBody = z.object({
  magnet: z.string().max(TORRENT_LIMITS.magnetMax).optional(),
  description: z.string().trim().max(TORRENT_LIMITS.descriptionMax).default(""),
  confirmPrivate: z.union([z.boolean(), z.literal("true"), z.literal("false")]).default(false),
});

async function readAdd(req: FastifyRequest): Promise<{ body: z.infer<typeof addBody>; file: Buffer | null }> {
  if (!req.isMultipart()) return { body: parse(addBody, req.body), file: null };
  const fields: Record<string, string> = {};
  let file: Buffer | null = null;
  for await (const part of req.parts({ limits: { fileSize: TORRENT_LIMITS.fileBytes, files: 1, fields: 5 } })) {
    if (part.type === "field") fields[part.fieldname] = String(part.value);
    else {
      file = await part.toBuffer().catch(() => null);
      if (!file) throw new HttpError(413, "too_large", `Arquivo maior que ${TORRENT_LIMITS.fileBytes / 1024 / 1024} MB`);
    }
  }
  return { body: parse(addBody, fields), file };
}

function saveMeta(id: string, meta: Metainfo & Partial<Pick<TorrentFileData, "createdBy" | "createdAt" | "comment">>, file: Buffer | null): void {
  const stored: StoredMeta = { pieceLength: meta.pieceLength, pieceCount: meta.pieceCount, private: meta.private, createdBy: meta.createdBy ?? null, createdAt: meta.createdAt ?? null, comment: meta.comment ?? null };
  run("UPDATE torrents SET name = ?, info_hash = ?, info_hash_v2 = ?, size = ?, file_count = ?, meta = ? WHERE id = ?", meta.name, meta.infoHash, meta.infoHashV2, meta.size, meta.files.length, JSON.stringify(stored), id);
  run("INSERT OR REPLACE INTO torrent_data (torrent_id, files, file) VALUES (?, ?, ?)", id, JSON.stringify(meta.files), file);
}

async function add(req: FastifyRequest, channel: Channel, userId: string): Promise<Torrent> {
  limit(userId);
  const { body, file } = await readAdd(req);
  let data: TorrentFileData | null = null;
  if (file) {
    try { data = parseTorrentFile(file); } catch { throw badRequest("Arquivo .torrent inválido"); }
  }
  const source = data ?? (body.magnet ? parseMagnet(body.magnet) : null);
  if (!source) throw badRequest("Magnet inválido");
  const twin = one<{ id: string }>("SELECT id FROM torrents WHERE channel_id = ? AND ((info_hash IS NOT NULL AND info_hash = ?) OR (info_hash_v2 IS NOT NULL AND info_hash_v2 = ?))", channel.id, source.infoHash, source.infoHashV2);
  if (twin) throw conflict("Este torrent já está na sala.");
  // Nothing is stored or asked before the person agrees: the trackers may carry their personal key.
  const sensitive = !!data?.private || source.trackers.some(hasPasskey);
  if (sensitive && body.confirmPrivate !== true && body.confirmPrivate !== "true") throw new HttpError(409, TORRENT_PRIVATE, "Torrent de tracker privado");
  if (one<{ n: number }>("SELECT COUNT(*) AS n FROM torrents WHERE channel_id = ?", channel.id)!.n >= PER_CHANNEL) throw badRequest(`A sala já tem ${PER_CHANNEL} torrents`);
  const id = newId();
  tx(() => {
    run(
      "INSERT INTO torrents (id, channel_id, author_id, added_at, description, name, info_hash, info_hash_v2, trackers, size, sensitive) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, channel.id, userId, now(), body.description, source.name ?? source.infoHash ?? source.infoHashV2!, source.infoHash, source.infoHashV2, JSON.stringify(source.trackers), source.size, sensitive ? 1 : 0,
    );
    if (data) saveMeta(id, data, file);
  });
  if (!data) void findMetadata(id);
  void refreshStats([id]);
  changed(channel.id);
  return toTorrent(torrentRow(channel, id));
}

// Metadata of magnet links ------------------------------------------------------

let metadataActive = 0;
const metadataWaiting: (() => void)[] = [];

/**
 * Asks peers, only while the room allows it. Announcing with someone's passkey would act as their
 * account in the private tracker, so those magnets keep only what the link says.
 */
async function findMetadata(id: string): Promise<void> {
  const allowed = () => {
    const row = one<Row>(`${SELECT} WHERE t.id = ?`, id);
    return row && !row.meta && !row.sensitive && row.meta_tries < METADATA_TRIES && getChannel(row.channel_id)?.torrentNetwork === "full" ? row : null;
  };
  const first = allowed();
  if (!first || fetching.has(id)) return;
  fetching.add(id);
  if (metadataActive >= METADATA_PARALLEL) await new Promise<void>((resolve) => metadataWaiting.push(resolve));
  else metadataActive++;
  try {
    const row = allowed();
    if (!row) return;
    run("UPDATE torrents SET meta_tries = meta_tries + 1 WHERE id = ?", id);
    const trackers = JSON.parse(row.trackers) as string[];
    const info = await fetchMetadata(route(), { infoHash: row.info_hash, infoHashV2: row.info_hash_v2, trackers });
    if (!info || !allowed()) return;
    const meta = parseInfo(info);
    tx(() => saveMeta(id, meta, buildTorrentFile(info, meta, trackers)));
  } catch {
    // Unreachable proxy or VPN, or metadata that makes no sense: the link's own data stays.
  } finally {
    fetching.delete(id);
    const next = metadataWaiting.shift();
    if (next) next();
    else metadataActive--;
    changed(first.channel_id);
  }
}

// Seeders and leechers ----------------------------------------------------------

async function refreshStats(ids: readonly string[]): Promise<void> {
  const rows = ids.flatMap((id) => one<Row>(`${SELECT} WHERE t.id = ?`, id) ?? []).filter((r) => (getChannel(r.channel_id)?.torrentNetwork ?? "off") !== "off");
  if (!rows.length) return;
  const time = Date.now();
  for (const r of rows) run("UPDATE torrents SET scraped_at = ? WHERE id = ?", time, r.id);
  const byTracker = new Map<string, Set<string>>();
  const hashOf = (r: Row) => r.info_hash ?? r.info_hash_v2!;
  for (const r of rows) {
    for (const tracker of (JSON.parse(r.trackers) as string[]).slice(0, TRACKERS_ASKED)) byTracker.set(tracker, (byTracker.get(tracker) ?? new Set()).add(hashOf(r)));
  }
  const best = new Map<string, Stats>();
  const work = [...byTracker];
  await Promise.all(Array.from({ length: Math.min(TRACKERS_PARALLEL, work.length) }, async () => {
    for (let next = work.shift(); next; next = work.shift()) {
      const stats = await scrape(route(), next[0], [...next[1]], AbortSignal.timeout(TRACKER_MS)).catch(() => null);
      for (const [hash, s] of stats ?? []) {
        // Trackers share peers, so their counts are never added up.
        const kept = best.get(hash);
        best.set(hash, kept ? { seeders: Math.max(kept.seeders, s.seeders), leechers: Math.max(kept.leechers, s.leechers), completed: Math.max(kept.completed, s.completed) } : s);
      }
    }
  }));
  const touched = new Set<string>();
  for (const r of rows) {
    const s = best.get(hashOf(r));
    if (!s) continue;
    run("UPDATE torrents SET seeders = ?, leechers = ?, completed = ?, checked_at = ? WHERE id = ?", s.seeders, s.leechers, s.completed, Date.now(), r.id);
    touched.add(r.channel_id);
  }
  for (const channelId of touched) changed(channelId);
}

let refreshing = false;
export async function refreshDue(): Promise<void> {
  if (refreshing || !serving()) return;
  refreshing = true;
  try {
    const due = all<{ id: string; meta: string | null }>("SELECT t.id, t.meta FROM torrents t JOIN channels c ON c.id = t.channel_id WHERE t.scraped_at <= ? AND COALESCE(c.torrent_network, 'full') <> 'off' ORDER BY t.scraped_at LIMIT 2000", Date.now() - REFRESH_MS);
    for (const row of due) if (!row.meta) void findMetadata(row.id);
    await refreshStats(due.map((row) => row.id));
  } finally {
    refreshing = false;
  }
}

export function startTorrents(): void {
  void refreshDue();
  setInterval(() => void refreshDue(), 60_000).unref();
}

// Routes ------------------------------------------------------------------------

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  q: z.string().trim().max(100).default(""),
  sort: z.enum(["recent", "name", "size", "seeders"]).default("recent"),
});
const filesQuery = z.object({ offset: z.coerce.number().int().min(0).max(10_000_000).default(0) });
const ORDER = {
  recent: "t.added_at DESC, t.id DESC",
  name: "t.name COLLATE NOCASE, t.id",
  size: "t.size DESC NULLS LAST, t.id",
  seeders: "t.seeders DESC NULLS LAST, t.id",
} as const;

export function torrentRoutes(app: FastifyInstance): void {
  app.get<Params<"id">>("/channels/:id/torrents", async (req): Promise<TorrentPage> => {
    const { channel, perms } = torrentRoom(req, req.params.id);
    const query = parse(listQuery, req.query);
    const search = `%${query.q.replace(/[\\%_]/g, "\\$&")}%`;
    const moderator = has(perms, Permission.MANAGE_MESSAGES);
    const where = "t.channel_id = ? AND (? = '' OR t.name LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.info_hash = lower(?) OR t.info_hash_v2 = lower(?))" + (moderator ? "" : ` AND ${notHiddenSql("torrent", "t.id")}`);
    const params = [channel.id, query.q, search, search, query.q, query.q, ...(moderator ? [] : [channel.id])];
    const total = one<{ n: number }>(`SELECT COUNT(*) AS n FROM torrents t WHERE ${where}`, ...params)!.n;
    const rows = all<Row>(`${SELECT} WHERE ${where} ORDER BY ${ORDER[query.sort]} LIMIT ? OFFSET ?`, ...params, query.limit, query.offset);
    const next = query.offset + rows.length;
    const hidden = moderator ? hiddenAmong("torrent", rows.map((r) => r.id)) : new Set<string>();
    return { torrents: rows.map((r) => (hidden.has(r.id) ? { ...toTorrent(r), hidden: true } : toTorrent(r))), nextOffset: next < total && rows.length ? next : null, total };
  });

  app.post<Params<"id">>("/channels/:id/torrents", async (req): Promise<Torrent> => {
    const { userId, channel, perms } = torrentRoom(req, req.params.id);
    if (!has(perms, Permission.ADD_TORRENTS)) throw forbidden("Sem permissão para adicionar torrents");
    return add(req, channel, userId);
  });

  app.get<Params<"id" | "torrentId">>("/channels/:id/torrents/:torrentId/files", async (req): Promise<TorrentFilePage> => {
    const { channel, perms } = torrentRoom(req, req.params.id);
    const row = torrentRow(channel, req.params.torrentId, perms);
    const { offset } = parse(filesQuery, req.query);
    const files = JSON.parse(one<{ files: string }>("SELECT files FROM torrent_data WHERE torrent_id = ?", row.id)?.files ?? "[]") as TorrentFile[];
    const page = files.slice(offset, offset + FILES_PAGE);
    return { files: page, nextOffset: offset + page.length < files.length ? offset + page.length : null, total: files.length };
  });

  app.get<Params<"id" | "torrentId">>("/channels/:id/torrents/:torrentId/file", async (req, reply) => {
    const { channel, perms } = torrentRoom(req, req.params.id);
    const row = torrentRow(channel, req.params.torrentId, perms);
    const file = one<{ file: Uint8Array | null }>("SELECT file FROM torrent_data WHERE torrent_id = ?", row.id)?.file;
    if (!file) throw notFound("Arquivo .torrent");
    return reply
      .header("content-type", "application/x-bittorrent")
      .header("x-content-type-options", "nosniff")
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(`${row.name.replace(/[/\\]/g, "_")}.torrent`).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`)
      .send(Buffer.from(file));
  });

  // Whoever shared it, or an administrator (decided 2026-12-03).
  app.delete<Params<"id" | "torrentId">>("/channels/:id/torrents/:torrentId", async (req) => {
    const { userId, channel, perms } = torrentRoom(req, req.params.id);
    const row = torrentRow(channel, req.params.torrentId);
    if (row.author_id !== userId && !has(perms, Permission.ADMINISTRATOR)) throw forbidden();
    run("DELETE FROM torrents WHERE id = ?", row.id);
    changed(channel.id);
    return {};
  });
}
