// Reports of shared files and torrents (decided 2026-12-03). Members report an item; after the
// community's threshold of different people, it is hidden from everyone but the room's moderators
// (MANAGE_MESSAGES) until one of them keeps or removes it. The instance owner reviews them through
// the server dashboard, which acts as the community owner.
import {
  has, Permission, REPORT_EXISTS, REPORT_LIMITS, REPORT_REASONS,
  type Channel, type ReportedItem, type ReportKind, type ReportList, type ReportReason,
} from "@annoy/protocol";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "./auth.ts";
import { all, now, one, run, tx } from "./db.ts";
import { badRequest, HttpError, notFound } from "./errors.ts";
import { sendToChannel, sendToUsers } from "./events.ts";
import { channelPermissions, requireChannel, requireServer } from "./perms.ts";
import { uploadsRemoved } from "./playback.ts";
import { isHidden, reportThreshold } from "./report-state.ts";
import { getChannel, getChannels, getMessage, getUser, memberIds } from "./repo.ts";
import { discardBlobs } from "./uploads.ts";
import { parse, type Params } from "./validate.ts";

const PER_MINUTE = 30;
const ROOM: Record<ReportKind, Channel["type"]> = { file: "files", torrent: "torrent" };

const reportBody = z.object({
  kind: z.enum(["file", "torrent"]),
  itemId: z.string().min(1).max(64),
  reason: z.enum(REPORT_REASONS as [ReportReason, ...ReportReason[]]),
  details: z.string().trim().max(REPORT_LIMITS.detailsMax).default(""),
}).strict();
const resolveBody = z.object({ kind: z.enum(["file", "torrent"]), itemId: z.string().min(1).max(64), action: z.enum(["keep", "remove"]) }).strict();
const thresholdBody = z.object({ threshold: z.number().int().min(REPORT_LIMITS.thresholdMin).max(REPORT_LIMITS.thresholdMax) }).strict();

const isModerator = (channel: Channel, userId: string) => has(channelPermissions(channel, userId), Permission.VIEW_CHANNEL | Permission.MANAGE_MESSAGES);

/** Room of a reported item, or null when it no longer exists. */
function itemRoom(kind: ReportKind, itemId: string): string | null {
  return kind === "file"
    ? one<{ channel_id: string }>("SELECT m.channel_id FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.id = ?", itemId)?.channel_id ?? null
    : one<{ channel_id: string }>("SELECT channel_id FROM torrents WHERE id = ?", itemId)?.channel_id ?? null;
}

/** Reports of files and torrents that are gone (deleted messages, rooms or torrents). */
export function sweepReports(): void {
  run("DELETE FROM content_reports WHERE kind = 'file' AND item_id NOT IN (SELECT id FROM attachments)");
  run("DELETE FROM content_reports WHERE kind = 'torrent' AND item_id NOT IN (SELECT id FROM torrents)");
}

/** The room shows the item again or stops showing it. */
function itemChanged(channel: Channel, kind: ReportKind, itemId: string): void {
  if (kind === "torrent") { sendToChannel(channel, { t: "TORRENTS_UPDATE", d: { channelId: channel.id } }); return; }
  const messageId = one<{ message_id: string }>("SELECT message_id FROM attachments WHERE id = ?", itemId)?.message_id;
  const message = messageId && getMessage(messageId);
  if (message) sendToChannel(channel, { t: "MESSAGE_UPDATE", d: message });
}

function reportsChanged(serverId: string): void {
  const rooms = getChannels(serverId).filter((c) => c.type === "files" || c.type === "torrent");
  sendToUsers(memberIds(serverId).filter((userId) => rooms.some((room) => isModerator(room, userId))), { t: "REPORTS_UPDATE", d: { serverId } });
}

const asked = new Map<string, { at: number; count: number }>();
function limit(userId: string): void {
  const time = Date.now();
  if (asked.size > 5000) for (const [id, b] of asked) if (time - b.at >= 60_000) asked.delete(id);
  const bucket = asked.get(userId);
  if (!bucket || time - bucket.at >= 60_000) asked.set(userId, { at: time, count: 1 });
  else if (++bucket.count > PER_MINUTE) throw new HttpError(429, "resource_limit", "Muitas denúncias. Tente de novo em um minuto.");
}

function listFor(serverId: string, userId: string): ReportedItem[] {
  sweepReports();
  const rooms = new Map(getChannels(serverId).filter((c) => (c.type === "files" || c.type === "torrent") && isModerator(c, userId)).map((c) => [c.id, c]));
  if (!rooms.size) return [];
  const rows = all<{ kind: ReportKind; item_id: string; channel_id: string; reporter_id: string; reason: ReportReason; details: string; created_at: string }>(
    "SELECT kind, item_id, channel_id, reporter_id, reason, details, created_at FROM content_reports WHERE server_id = ? ORDER BY created_at DESC",
    serverId,
  ).filter((r) => rooms.has(r.channel_id));
  const threshold = reportThreshold(serverId);
  const items = new Map<string, ReportedItem>();
  for (const r of rows) {
    const key = `${r.kind}:${r.item_id}`;
    let item = items.get(key);
    if (!item) {
      const room = rooms.get(r.channel_id)!;
      const base = { kind: r.kind, channelId: room.id, channelName: room.name, itemId: r.item_id, hidden: false, reports: [] };
      if (r.kind === "file") {
        const a = one<{ filename: string; size: number; message_id: string; author_id: string; created_at: string }>(
          "SELECT a.filename, a.size, a.message_id, m.author_id, m.created_at FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.id = ?", r.item_id,
        );
        if (!a) continue;
        item = { ...base, messageId: a.message_id, name: a.filename, size: a.size, url: `/api/uploads/${r.item_id}/${encodeURIComponent(a.filename)}`, author: getUser(a.author_id) ?? null, addedAt: a.created_at };
      } else {
        const t = one<{ name: string; size: number | null; author_id: string | null; added_at: string }>("SELECT name, size, author_id, added_at FROM torrents WHERE id = ?", r.item_id);
        if (!t) continue;
        item = { ...base, messageId: null, name: t.name, size: t.size, url: null, author: (t.author_id && getUser(t.author_id)) || null, addedAt: t.added_at };
      }
      items.set(key, item);
    }
    item.reports.push({ reporter: getUser(r.reporter_id) ?? null, reason: r.reason, details: r.details, createdAt: r.created_at });
  }
  for (const item of items.values()) item.hidden = item.reports.length >= threshold;
  return [...items.values()];
}

async function remove(channel: Channel, kind: ReportKind, itemId: string): Promise<void> {
  if (kind === "torrent") {
    run("DELETE FROM torrents WHERE id = ?", itemId);
    run("DELETE FROM content_reports WHERE kind = 'torrent' AND item_id = ?", itemId);
    sendToChannel(channel, { t: "TORRENTS_UPDATE", d: { channelId: channel.id } });
    return;
  }
  const messageId = one<{ message_id: string }>("SELECT message_id FROM attachments WHERE id = ?", itemId)!.message_id;
  // Only the reported file goes; a share left without files goes with it, as every message of a files room carries files.
  const emptied = tx(() => {
    run("DELETE FROM attachments WHERE id = ?", itemId);
    run("DELETE FROM content_reports WHERE kind = 'file' AND item_id = ?", itemId);
    const left = one<{ n: number }>("SELECT COUNT(*) AS n FROM attachments WHERE message_id = ?", messageId)!.n;
    if (!left) run("DELETE FROM messages WHERE id = ?", messageId);
    return !left;
  });
  await discardBlobs([itemId]);
  uploadsRemoved(channel, [itemId]);
  if (emptied) sendToChannel(channel, { t: "MESSAGE_DELETE", d: { channelId: channel.id, messageId } });
  else { const message = getMessage(messageId); if (message) sendToChannel(channel, { t: "MESSAGE_UPDATE", d: message }); }
}

export function reportRoutes(app: FastifyInstance): void {
  app.post<Params<"id">>("/channels/:id/reports", async (req) => {
    const userId = requireUser(req);
    const { channel } = requireChannel(req.params.id, userId);
    const body = parse(reportBody, req.body);
    if (channel.type !== ROOM[body.kind] || !channel.serverId) throw badRequest("Este item não pode ser denunciado aqui");
    if (itemRoom(body.kind, body.itemId) !== channel.id) throw notFound("Item");
    // Someone who cannot see a hidden item cannot report it either.
    if (isHidden(body.kind, body.itemId) && !isModerator(channel, userId)) throw notFound("Item");
    limit(userId);
    const serverId = channel.serverId;
    const before = isHidden(body.kind, body.itemId);
    const added = run(
      "INSERT OR IGNORE INTO content_reports (server_id, channel_id, kind, item_id, reporter_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      serverId, channel.id, body.kind, body.itemId, userId, body.reason, body.details, now(),
    );
    if (!added) throw new HttpError(409, REPORT_EXISTS, "Você já denunciou este item.");
    const hidden = isHidden(body.kind, body.itemId);
    if (hidden !== before) itemChanged(channel, body.kind, body.itemId);
    reportsChanged(serverId);
    return { hidden };
  });

  app.get<Params<"id">>("/servers/:id/reports", async (req): Promise<ReportList> => {
    const userId = requireUser(req);
    requireServer(req.params.id, userId);
    return { threshold: reportThreshold(req.params.id), items: listFor(req.params.id, userId) };
  });

  app.post<Params<"id">>("/servers/:id/reports/resolve", async (req) => {
    const userId = requireUser(req);
    requireServer(req.params.id, userId);
    const body = parse(resolveBody, req.body);
    const roomId = itemRoom(body.kind, body.itemId);
    const channel = roomId ? getChannel(roomId) : undefined;
    if (!channel || channel.serverId !== req.params.id || !isModerator(channel, userId)) throw notFound("Item");
    if (body.action === "remove") await remove(channel, body.kind, body.itemId);
    else {
      const wasHidden = isHidden(body.kind, body.itemId);
      run("DELETE FROM content_reports WHERE kind = ? AND item_id = ?", body.kind, body.itemId);
      if (wasHidden) itemChanged(channel, body.kind, body.itemId);
    }
    reportsChanged(req.params.id);
    return {};
  });

  // The community's owner and whoever manages it choose how many reports hide an item.
  app.put<Params<"id">>("/servers/:id/reports/threshold", async (req): Promise<ReportList> => {
    const userId = requireUser(req);
    requireServer(req.params.id, userId, Permission.MANAGE_SERVER);
    const { threshold } = parse(thresholdBody, req.body);
    const old = reportThreshold(req.params.id);
    run("UPDATE servers SET report_threshold = ? WHERE id = ?", threshold, req.params.id);
    const counts = all<{ kind: ReportKind; item_id: string; channel_id: string; n: number }>(
      "SELECT kind, item_id, channel_id, COUNT(*) AS n FROM content_reports WHERE server_id = ? GROUP BY kind, item_id, channel_id", req.params.id,
    );
    for (const c of counts) {
      if ((c.n >= old) === (c.n >= threshold)) continue;
      const channel = getChannel(c.channel_id);
      if (channel) itemChanged(channel, c.kind, c.item_id);
    }
    reportsChanged(req.params.id);
    return { threshold, items: listFor(req.params.id, userId) };
  });
}
