import { anonymizeMessages } from "../annoy-members.ts";
import { createAvatar, createBanner, discardAvatar, MAX_AVATAR_BYTES } from "../avatars.ts";
import { config } from "../config.ts";
import { refreshActivityAccess } from "../activity.ts";
import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  has,
  LIMITS,
  Permission,
  type Ban,
  type Invite,
  type ChannelType,
  type MemberPage,
  type ServerSummaryPage,
  type ServerState,
  type PublicSticker,
  type ServerStickerList,
} from "@annoy/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth.ts";
import { all, now, one, run, tx } from "../db.ts";
import { badRequest, forbidden, HttpError, notFound } from "../errors.ts";
import { sendToUser, serverChanged } from "../events.ts";
import { inviteCode, newId } from "../ids.ts";
import { channelPermissions, rank, requireOutranks, requireServer } from "../perms.ts";
import { getChannels, getMember, getMembers, getMembersPage, getRole, getRoles, getServer, getUsers, isMember, serverSummariesPage } from "../repo.ts";
import { requireServerQuota } from "../instance.ts";
import { createStickerFile, DEFAULT_STICKER_LIMIT, discardStickerFile, MAX_STICKER_BYTES, readStickerFile, STICKER_ID } from "../stickers.ts";
import { discardBlobs } from "../uploads.ts";
import { parse, type Params } from "../validate.ts";
import { channelName, requireCategoryAccepts, requireFreeChannelName, SLUG_TYPES, slug } from "../channel-order.ts";
import { disconnectUser, setServerMute, voiceStatesFor } from "../voice-backend.ts";

const name = z.string().trim().min(1).max(LIMITS.nameMax);
const color = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/)
  .nullable();
const permissions = z.number().int().min(0).max(ALL_PERMISSIONS);

const createServer = z.object({ name });
const patchServer = z.object({ name: name.optional(), iconUrl: z.null().optional(), bannerUrl: z.null().optional() }).refine((body) => body.name !== undefined || body.iconUrl === null || body.bannerUrl === null, "Nenhuma alteração informada");
const transferOwnership = z.object({ userId: z.string().min(1).max(128) }).strict();
const stickerName = z.string().trim().min(1).max(32);

const stickerUrl = (req: FastifyRequest, id: string) => new URL(`/api/stickers/${id}.webp`, config.publicUrl || `${req.protocol}://${req.host}`).toString();
const stickerLimit = (serverId: string) => one<{ sticker_limit: number | null }>("SELECT sticker_limit FROM servers WHERE id = ?", serverId)?.sticker_limit ?? DEFAULT_STICKER_LIMIT;
const stickerCount = (serverId: string) => one<{ n: number }>("SELECT count(*) AS n FROM server_stickers WHERE server_id = ?", serverId)!.n;
function stickerList(req: FastifyRequest, serverId: string): ServerStickerList {
  const rows = all<{ id: string; name: string }>("SELECT id, name FROM server_stickers WHERE server_id = ? ORDER BY created_at, id", serverId);
  return { stickers: rows.map((r) => ({ id: r.id, name: r.name, url: stickerUrl(req, r.id) })), limit: stickerLimit(serverId) };
}
const createChannel = z.object({
  name,
  type: z.enum(["category", "text", "voice", "files", "code", "theater", "song", "torrent"]),
  parentId: z.string().nullable().optional(),
  topic: z.string().max(LIMITS.topicMax).optional(),
  categoryKind: z.enum(["mixed", "text", "voice"]).optional(),
  torrentNetwork: z.enum(["full", "trackers", "off"]).optional(),
});
const createRole = z.object({ name, color: color.optional(), permissions: permissions.optional() });
const patchRole = z.object({
  name: name.optional(),
  color: color.optional(),
  permissions: permissions.optional(),
  position: z.number().int().min(1).optional(),
});
const patchMember = z.object({ nick: z.string().trim().max(LIMITS.usernameMax).nullable() });
const createInvite = z.object({
  maxUses: z.number().int().min(1).max(10_000).nullable().optional(),
  expiresInHours: z.number().min(0.5).max(24 * 30).nullable().optional(),
});
const memberPageQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), after: z.string().max(512).optional(), q: z.string().trim().max(100).default("") });
const serverQuery = z.object({ membersLimit: z.coerce.number().int().min(1).max(100).optional() });
const serverListQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), after: z.string().max(512).optional(), q: z.string().trim().max(100).default("") });
const banBody = z.object({ reason: z.string().max(512).optional() });
const voiceMod = z.object({ serverMute: z.boolean().optional(), disconnect: z.boolean().optional() });


/** Removes a server with its channels, messages and attachment files. */
export async function deleteServer(serverId: string, actorId: string): Promise<void> {
  const stickers = all<{ id: string }>("SELECT id FROM server_stickers WHERE server_id = ?", serverId).map((r) => r.id);
  const { members, blobs, icon, banner } = tx(() => {
    const server = getServer(serverId);
    if (!server) throw notFound("Servidor");
    const members = all<{ user_id: string }>("SELECT user_id FROM members WHERE server_id = ?", serverId);
    if (server.ownerId === actorId && members.some((m) => m.user_id !== actorId))
      throw forbidden("Transfira a propriedade antes de excluir um servidor com outros membros.");
    const blobs = all<{ id: string }>(
      "SELECT a.id FROM attachments a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id WHERE c.server_id = ?",
      serverId,
    ).map((r) => r.id);
    run("DELETE FROM servers WHERE id = ?", serverId);
    return { members, blobs, icon: server.iconUrl, banner: server.bannerUrl ?? null };
  });
  for (const m of members) disconnectUser(serverId, m.user_id);
  refreshActivityAccess();
  await discardAvatar(icon);
  await discardAvatar(banner);
  for (const id of stickers) await discardStickerFile(id);
  await discardBlobs(blobs);
  for (const m of members) sendToUser(m.user_id, { t: "SERVER_REMOVE", d: { serverId } });
}

export async function serverState(serverId: string, userId: string, membersLimit?: number): Promise<ServerState> {
  const { server, perms } = requireServer(serverId, userId);
  const channels = getChannels(serverId).filter((c) => has(channelPermissions(c, userId), Permission.VIEW_CHANNEL));
  const page = membersLimit ? await getMembersPage(serverId, membersLimit, null) : null;
  const members = page ? [getMember(serverId, userId), ...page.members].filter((member, index, all): member is NonNullable<typeof member> => !!member && all.findIndex((other) => other?.user.id === member.user.id) === index) : getMembers(serverId);
  return {
    server,
    channels,
    roles: getRoles(serverId),
    members,
    ...(page && { membersNextCursor: page.nextCursor, membersTotal: page.total }),
    voiceStates: voiceStatesFor(serverId).filter((v) => channels.some((c) => c.id === v.channelId)),
    permissions: perms,
  };
}

export function insertChannel(serverId: string, type: ChannelType, channelName: string, parentId: string | null, topic = "", createdBy: string | null = null, temporary = false): string {
  const id = newId();
  const pos = one<{ p: number | null }>("SELECT MAX(position) AS p FROM channels WHERE server_id = ?", serverId)?.p ?? -1;
  run(
    "INSERT INTO channels (id, server_id, type, name, topic, parent_id, position, created_at, created_by, temporary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    serverId,
    type,
    SLUG_TYPES.has(type) ? slug(channelName) : channelName.trim(),
    topic,
    parentId,
    pos + 1,
    now(),
    createdBy,
    temporary ? 1 : 0,
  );
  return id;
}

/** Granting permissions the actor lacks would let MANAGE_ROLES escalate itself. */
function requireGrantable(actorPerms: number, requested: number): void {
  if (!has(actorPerms, Permission.ADMINISTRATOR) && (requested & ~actorPerms) !== 0) {
    throw forbidden("Você não pode conceder permissões que não possui");
  }
}

function removeMember(serverId: string, userId: string): void {
  run("DELETE FROM members WHERE server_id = ? AND user_id = ?", serverId, userId);
  disconnectUser(serverId, userId);
  sendToUser(userId, { t: "SERVER_REMOVE", d: { serverId } });
  serverChanged(serverId);
}

export function serverRoutes(app: FastifyInstance): void {
  app.get("/servers", async (req): Promise<ServerSummaryPage> => {
    const query = parse(serverListQuery, req.query);
    return serverSummariesPage(requireUser(req), query.limit, query.after ?? null, query.q);
  });

  // Servers ----------------------------------------------------------------

  app.post("/servers", async (req) => {
    const userId = requireUser(req);
    const body = parse(createServer, req.body);
    requireServerQuota(userId);
    const id = newId();
    tx(() => {
      const t = now();
      run("INSERT INTO servers (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)", id, body.name, userId, t);
      // @everyone shares the server id, like Discord.
      run("INSERT INTO roles (id, server_id, name, color, permissions, position) VALUES (?, ?, '@everyone', NULL, ?, 0)", id, id, DEFAULT_EVERYONE_PERMISSIONS);
      run("INSERT INTO members (server_id, user_id, nick, joined_at) VALUES (?, ?, NULL, ?)", id, userId, t);
      const text = insertChannel(id, "category", "Canais de texto", null);
      insertChannel(id, "text", "geral", text);
      const voice = insertChannel(id, "category", "Canais de voz", null);
      insertChannel(id, "voice", "Geral", voice);
    });
    const server = getServer(id)!;
    sendToUser(userId, { t: "SERVER_CREATE", d: server });
    return server;
  });

  app.get<Params<"id">>("/servers/:id", async (req): Promise<ServerState> => {
    const query = parse(serverQuery, req.query);
    return serverState(req.params.id, requireUser(req), query.membersLimit);
  });

  app.get<Params<"id">>("/servers/:id/members", async (req): Promise<MemberPage> => {
    const userId = requireUser(req);
    requireServer(req.params.id, userId);
    const query = parse(memberPageQuery, req.query);
    return getMembersPage(req.params.id, query.limit, query.after ?? null, query.q);
  });

  app.patch<Params<"id">>("/servers/:id", async (req) => {
    const userId = requireUser(req);
    requireServer(req.params.id, userId, Permission.MANAGE_SERVER);
    const body = parse(patchServer, req.body);
    const previous = getServer(req.params.id);
    if (body.name !== undefined) run("UPDATE servers SET name = ? WHERE id = ?", body.name, req.params.id);
    if (body.iconUrl === null) { run("UPDATE servers SET icon_url = NULL WHERE id = ?", req.params.id); await discardAvatar(previous?.iconUrl); }
    if (body.bannerUrl === null) { run("UPDATE servers SET banner_url = NULL WHERE id = ?", req.params.id); await discardAvatar(previous?.bannerUrl); }
    serverChanged(req.params.id);
    return getServer(req.params.id);
  });

  app.post<Params<"id">>("/servers/:id/icon", async (req) => {
    requireServer(req.params.id, requireUser(req), Permission.MANAGE_SERVER);
    const file = await req.file({ limits: { fileSize: MAX_AVATAR_BYTES, files: 1, fields: 0 } });
    if (!file) throw badRequest("Selecione uma imagem");
    const bytes = await file.toBuffer();
    if (file.file.truncated) throw new HttpError(413, "too_large", "A imagem deve ter no máximo 8 MB");
    const path = await createAvatar(bytes);
    let previous: string | null = null;
    try {
      requireServer(req.params.id, requireUser(req), Permission.MANAGE_SERVER);
      previous = getServer(req.params.id)?.iconUrl ?? null;
      run("UPDATE servers SET icon_url = ? WHERE id = ?", new URL(path, config.publicUrl || `${req.protocol}://${req.host}`).toString(), req.params.id);
    } catch (error) { await discardAvatar(path); throw error; }
    serverChanged(req.params.id);
    await discardAvatar(previous).catch((error) => app.log.warn(error));
    return getServer(req.params.id);
  });

  app.post<Params<"id">>("/servers/:id/banner", async (req) => {
    requireServer(req.params.id, requireUser(req), Permission.MANAGE_SERVER);
    const file = await req.file({ limits: { fileSize: MAX_AVATAR_BYTES, files: 1, fields: 0 } });
    if (!file) throw badRequest("Selecione uma imagem");
    const bytes = await file.toBuffer();
    if (file.file.truncated) throw new HttpError(413, "too_large", "A imagem deve ter no máximo 8 MB");
    const path = await createBanner(bytes);
    let previous: string | null = null;
    try {
      requireServer(req.params.id, requireUser(req), Permission.MANAGE_SERVER);
      previous = getServer(req.params.id)?.bannerUrl ?? null;
      run("UPDATE servers SET banner_url = ? WHERE id = ?", new URL(path, config.publicUrl || `${req.protocol}://${req.host}`).toString(), req.params.id);
    } catch (error) { await discardAvatar(path); throw error; }
    serverChanged(req.params.id);
    await discardAvatar(previous).catch((error) => app.log.warn(error));
    return getServer(req.params.id);
  });

  // --- The server's own stickers -------------------------------------------

  app.get<Params<"id">>("/servers/:id/stickers", async (req) => {
    requireServer(req.params.id, requireUser(req));
    return stickerList(req, req.params.id);
  });

  // Multipart: the "name" field first, then the image.
  app.post<Params<"id">>("/servers/:id/stickers", async (req) => {
    const userId = requireUser(req);
    const serverId = req.params.id;
    requireServer(serverId, userId, Permission.MANAGE_STICKERS);
    if (stickerCount(serverId) >= stickerLimit(serverId)) throw new HttpError(409, "stickers_full", `Este servidor já tem ${stickerLimit(serverId)} figurinhas.`);
    const file = await req.file({ limits: { fileSize: MAX_STICKER_BYTES, files: 1, fields: 1 } });
    if (!file) throw badRequest("Selecione uma imagem");
    const field = file.fields.name;
    const label = parse(stickerName, field && !Array.isArray(field) && "value" in field ? field.value : undefined);
    const bytes = await file.toBuffer();
    if (file.file.truncated) throw new HttpError(413, "too_large", "A figurinha deve ter no máximo 8 MB");
    const id = await createStickerFile(bytes);
    try {
      tx(() => {
        requireServer(serverId, userId, Permission.MANAGE_STICKERS);
        if (stickerCount(serverId) >= stickerLimit(serverId)) throw new HttpError(409, "stickers_full", `Este servidor já tem ${stickerLimit(serverId)} figurinhas.`);
        run("INSERT INTO server_stickers (id, server_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)", id, serverId, label, userId, now());
      });
    } catch (error) { await discardStickerFile(id); throw error; }
    return stickerList(req, serverId);
  });

  app.delete<{ Params: { id: string; stickerId: string } }>("/servers/:id/stickers/:stickerId", async (req) => {
    requireServer(req.params.id, requireUser(req), Permission.MANAGE_STICKERS);
    if (!run("DELETE FROM server_stickers WHERE id = ? AND server_id = ?", req.params.stickerId, req.params.id)) throw notFound("Figurinha");
    await discardStickerFile(req.params.stickerId);
    return stickerList(req, req.params.id);
  });

  // Public, so a sticker sent in a DM or another server still shows, with the server it comes from.
  app.get<{ Params: { id: string } }>("/stickers/:id.webp", async (req, reply) => {
    if (!STICKER_ID.test(req.params.id) || !one("SELECT 1 FROM server_stickers WHERE id = ?", req.params.id)) throw notFound("Figurinha");
    const bytes = await readStickerFile(req.params.id);
    return reply
      .type("image/webp")
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "public, max-age=31536000, immutable")
      .header("Content-Security-Policy", "sandbox; default-src 'none'")
      .send(bytes);
  });

  app.get<{ Params: { id: string } }>("/sticker-info/:id", async (req, reply): Promise<PublicSticker> => {
    const row = STICKER_ID.test(req.params.id)
      ? one<{ id: string; name: string; server_id: string }>("SELECT id, name, server_id FROM server_stickers WHERE id = ?", req.params.id)
      : undefined;
    const server = row && getServer(row.server_id);
    if (!row || !server) throw notFound("Figurinha");
    reply.header("Cache-Control", "public, max-age=300");
    return { id: row.id, name: row.name, url: stickerUrl(req, row.id), server: { id: server.id, name: server.name, iconUrl: server.iconUrl } };
  });

  app.delete<Params<"id">>("/servers/:id", async (req) => {
    const userId = requireUser(req);
    const { server } = requireServer(req.params.id, userId);
    if (server.ownerId !== userId) throw forbidden("Apenas o dono pode excluir o servidor");
    await deleteServer(server.id, userId);
    return {};
  });

  app.post<Params<"id">>("/servers/:id/ownership", async (req) => {
    const actor = requireUser(req);
    const { userId: target } = parse(transferOwnership, req.body);
    const serverId = req.params.id;
    tx(() => {
      const { server } = requireServer(serverId, actor);
      if (server.ownerId !== actor) throw forbidden("Apenas o dono pode transferir a propriedade.");
      if (target === actor) throw badRequest("Escolha outro membro para receber a propriedade.");
      if (!isMember(serverId, target)) throw badRequest("O novo dono precisa ser membro deste servidor.");
      const user = one<{ username: string; banned_at: string | null; imported_from: string | null }>(
        "SELECT username, banned_at, imported_from FROM users WHERE id = ?", target,
      );
      if (!user || user.banned_at || user.imported_from || user.username.startsWith("deleted."))
        throw badRequest("Escolha um membro com uma conta ativa.");
      run("UPDATE servers SET owner_id = ? WHERE id = ?", target, serverId);
    });
    serverChanged(serverId);
    return getServer(serverId);
  });

  // Channels ---------------------------------------------------------------

  app.post<Params<"id">>("/servers/:id/channels", async (req) => {
    const userId = requireUser(req);
    const serverId = req.params.id;
    requireServer(serverId, userId, Permission.MANAGE_CHANNELS);
    const body = parse(createChannel, req.body);
    let parentId = body.parentId ?? null;
    if (body.type === "category") parentId = null;
    if (parentId && !one("SELECT 1 AS x FROM channels WHERE id = ? AND server_id = ? AND type = 'category'", parentId, serverId)) {
      throw badRequest("Categoria inválida");
    }
    requireCategoryAccepts(serverId, parentId, body.type);
    requireFreeChannelName(serverId, body.type, channelName(body.type, body.name), parentId);
    const id = insertChannel(serverId, body.type, body.name, parentId, body.topic ?? "", userId);
    if (body.type === "category" && body.categoryKind && body.categoryKind !== "mixed") run("UPDATE channels SET category_kind = ? WHERE id = ?", body.categoryKind, id);
    if (body.type === "torrent" && body.torrentNetwork) run("UPDATE channels SET torrent_network = ? WHERE id = ?", body.torrentNetwork, id);
    serverChanged(serverId);
    return getChannels(serverId).find((c) => c.id === id);
  });

  // Roles ------------------------------------------------------------------

  app.post<Params<"id">>("/servers/:id/roles", async (req) => {
    const userId = requireUser(req);
    const serverId = req.params.id;
    const { perms } = requireServer(serverId, userId, Permission.MANAGE_ROLES);
    const body = parse(createRole, req.body);
    requireGrantable(perms, body.permissions ?? 0);
    const id = newId();
    tx(() => {
      // New roles start at the bottom of the hierarchy.
      run("UPDATE roles SET position = position + 1 WHERE server_id = ? AND position >= 1", serverId);
      run(
        "INSERT INTO roles (id, server_id, name, color, permissions, position) VALUES (?, ?, ?, ?, ?, 1)",
        id,
        serverId,
        body.name,
        body.color ?? null,
        body.permissions ?? 0,
      );
    });
    serverChanged(serverId);
    return getRole(id);
  });

  app.patch<Params<"id" | "roleId">>("/servers/:id/roles/:roleId", async (req) => {
    const userId = requireUser(req);
    const serverId = req.params.id;
    const { perms } = requireServer(serverId, userId, Permission.MANAGE_ROLES);
    const role = getRole(req.params.roleId);
    if (!role || role.serverId !== serverId) throw notFound("Cargo");
    const body = parse(patchRole, req.body);
    const isEveryone = role.id === serverId;
    if (!isEveryone) requireOutranks(serverId, userId, role.position);
    if (isEveryone && (body.name !== undefined || body.position !== undefined)) throw badRequest("@everyone só pode mudar permissões");
    if (body.permissions !== undefined) requireGrantable(perms, body.permissions);

    tx(() => {
      if (body.position !== undefined && body.position !== role.position) {
        if (rank(serverId, userId) <= body.position) throw forbidden("Não é possível mover acima do seu cargo");
        const max = one<{ p: number }>("SELECT MAX(position) AS p FROM roles WHERE server_id = ?", serverId)!.p;
        const target = Math.min(body.position, max);
        // Swap with the role currently at the target slot to keep positions unique.
        run("UPDATE roles SET position = ? WHERE server_id = ? AND position = ?", role.position, serverId, target);
        run("UPDATE roles SET position = ? WHERE id = ?", target, role.id);
      }
      if (body.name !== undefined) run("UPDATE roles SET name = ? WHERE id = ?", body.name, role.id);
      if (body.color !== undefined) run("UPDATE roles SET color = ? WHERE id = ?", body.color, role.id);
      if (body.permissions !== undefined) run("UPDATE roles SET permissions = ? WHERE id = ?", body.permissions, role.id);
    });
    serverChanged(serverId);
    return getRole(role.id);
  });

  app.delete<Params<"id" | "roleId">>("/servers/:id/roles/:roleId", async (req) => {
    const userId = requireUser(req);
    const serverId = req.params.id;
    requireServer(serverId, userId, Permission.MANAGE_ROLES);
    const role = getRole(req.params.roleId);
    if (!role || role.serverId !== serverId) throw notFound("Cargo");
    if (role.id === serverId) throw badRequest("@everyone não pode ser excluído");
    requireOutranks(serverId, userId, role.position);
    tx(() => {
      run("DELETE FROM roles WHERE id = ?", role.id);
      run("DELETE FROM overwrites WHERE target_id = ?", role.id);
      run("UPDATE roles SET position = position - 1 WHERE server_id = ? AND position > ?", serverId, role.position);
    });
    serverChanged(serverId);
    return {};
  });

  app.put<Params<"id" | "userId" | "roleId">>("/servers/:id/members/:userId/roles/:roleId", async (req) => {
    const actor = requireUser(req);
    const { id: serverId, userId, roleId } = req.params;
    requireServer(serverId, actor, Permission.MANAGE_ROLES);
    const role = getRole(roleId);
    if (!role || role.serverId !== serverId || role.id === serverId) throw notFound("Cargo");
    if (!isMember(serverId, userId)) throw notFound("Membro");
    requireOutranks(serverId, actor, role.position);
    run("INSERT OR IGNORE INTO member_roles (server_id, user_id, role_id) VALUES (?, ?, ?)", serverId, userId, roleId);
    serverChanged(serverId);
    return {};
  });

  app.delete<Params<"id" | "userId" | "roleId">>("/servers/:id/members/:userId/roles/:roleId", async (req) => {
    const actor = requireUser(req);
    const { id: serverId, userId, roleId } = req.params;
    requireServer(serverId, actor, Permission.MANAGE_ROLES);
    const role = getRole(roleId);
    if (!role || role.serverId !== serverId) throw notFound("Cargo");
    requireOutranks(serverId, actor, role.position);
    run("DELETE FROM member_roles WHERE server_id = ? AND user_id = ? AND role_id = ?", serverId, userId, roleId);
    serverChanged(serverId);
    return {};
  });

  // Members ----------------------------------------------------------------

  app.patch<Params<"id" | "userId">>("/servers/:id/members/:userId", async (req) => {
    const actor = requireUser(req);
    const { id: serverId } = req.params;
    const userId = req.params.userId === "@me" ? actor : req.params.userId;
    const { server, perms } = requireServer(serverId, actor);
    if (!isMember(serverId, userId)) throw notFound("Membro");
    if (userId !== actor) {
      if (!has(perms, Permission.MANAGE_SERVER) || server.ownerId === userId) throw forbidden();
      requireOutranks(serverId, actor, rank(serverId, userId));
    }
    const body = parse(patchMember, req.body);
    run("UPDATE members SET nick = ? WHERE server_id = ? AND user_id = ?", body.nick || null, serverId, userId);
    serverChanged(serverId);
    return {};
  });

  app.delete<Params<"id" | "userId">>("/servers/:id/members/:userId", async (req) => {
    const actor = requireUser(req);
    const { id: serverId } = req.params;
    const { server } = requireServer(serverId, actor);
    if (req.params.userId === "@me" || req.params.userId === actor) {
      if (server.ownerId === actor) throw badRequest("Transfira a propriedade para sair. Se estiver sozinho, você pode excluir o servidor.");
      // Leaving: the messages stay, by "Usuário desconhecido".
      anonymizeMessages(actor, serverId);
      removeMember(serverId, actor);
      return {};
    }
    const target = req.params.userId;
    requireServer(serverId, actor, Permission.KICK_MEMBERS);
    if (!isMember(serverId, target)) throw notFound("Membro");
    if (server.ownerId === target) throw forbidden("O dono não pode ser expulso");
    requireOutranks(serverId, actor, rank(serverId, target));
    removeMember(serverId, target);
    return {};
  });

  app.patch<Params<"id" | "userId">>("/servers/:id/members/:userId/voice", async (req) => {
    const actor = requireUser(req);
    const { id: serverId, userId } = req.params;
    requireServer(serverId, actor, Permission.MUTE_MEMBERS);
    if (userId !== actor) requireOutranks(serverId, actor, rank(serverId, userId));
    const body = parse(voiceMod, req.body);
    if (body.serverMute !== undefined) await setServerMute(serverId, userId, body.serverMute);
    if (body.disconnect) disconnectUser(serverId, userId);
    return {};
  });

  // Bans -------------------------------------------------------------------

  app.get<Params<"id">>("/servers/:id/bans", async (req): Promise<Ban[]> => {
    requireServer(req.params.id, requireUser(req), Permission.BAN_MEMBERS);
    const rows = all<{ user_id: string; reason: string }>("SELECT user_id, reason FROM bans WHERE server_id = ?", req.params.id);
    const users = getUsers(rows.map((r) => r.user_id));
    return rows.flatMap((r) => {
      const user = users.get(r.user_id);
      return user ? [{ user, reason: r.reason }] : [];
    });
  });

  app.put<Params<"id" | "userId">>("/servers/:id/bans/:userId", async (req) => {
    const actor = requireUser(req);
    const { id: serverId, userId } = req.params;
    const { server } = requireServer(serverId, actor, Permission.BAN_MEMBERS);
    if (userId === actor || server.ownerId === userId) throw forbidden("Não é possível banir este usuário");
    if (isMember(serverId, userId)) requireOutranks(serverId, actor, rank(serverId, userId));
    const body = parse(banBody, req.body);
    run("INSERT OR REPLACE INTO bans (server_id, user_id, reason, created_at) VALUES (?, ?, ?, ?)", serverId, userId, body.reason ?? "", now());
    if (isMember(serverId, userId)) removeMember(serverId, userId);
    return {};
  });

  app.delete<Params<"id" | "userId">>("/servers/:id/bans/:userId", async (req) => {
    requireServer(req.params.id, requireUser(req), Permission.BAN_MEMBERS);
    run("DELETE FROM bans WHERE server_id = ? AND user_id = ?", req.params.id, req.params.userId);
    return {};
  });

  // Invites ----------------------------------------------------------------

  app.post<Params<"id">>("/servers/:id/invites", async (req) => {
    const userId = requireUser(req);
    const { server } = requireServer(req.params.id, userId, Permission.CREATE_INVITE);
    const body = parse(createInvite, req.body);
    const code = inviteCode();
    const expiresAt = body.expiresInHours ? new Date(Date.now() + body.expiresInHours * 3_600_000).toISOString() : null;
    run(
      "INSERT INTO invites (code, server_id, creator_id, uses, max_uses, expires_at, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)",
      code,
      server.id,
      userId,
      body.maxUses ?? null,
      expiresAt,
      now(),
    );
    return invitePreview(code);
  });

  app.get<Params<"code">>("/invites/:code", async (req) => invitePreview(req.params.code));

  app.post<Params<"code">>("/invites/:code", async (req) => {
    const userId = requireUser(req);
    const invite = invitePreview(req.params.code);
    const serverId = invite.server.id;
    if (isMember(serverId, userId)) return invite.server;
    if (one("SELECT 1 AS x FROM bans WHERE server_id = ? AND user_id = ?", serverId, userId)) {
      throw forbidden("Você está banido deste servidor");
    }
    tx(() => {
      run("INSERT INTO members (server_id, user_id, nick, joined_at) VALUES (?, ?, NULL, ?)", serverId, userId, now());
      run("UPDATE invites SET uses = uses + 1 WHERE code = ?", invite.code);
    });
    sendToUser(userId, { t: "SERVER_CREATE", d: invite.server });
    serverChanged(serverId);
    return invite.server;
  });
}

function invitePreview(code: string): Invite {
  const row = one<{ code: string; server_id: string; uses: number; max_uses: number | null; expires_at: string | null }>(
    "SELECT code, server_id, uses, max_uses, expires_at FROM invites WHERE code = ?",
    code,
  );
  const server = row && getServer(row.server_id);
  if (!row || !server) throw notFound("Convite");
  if (row.expires_at && row.expires_at < now()) throw new HttpError(410, "invite_expired", "Convite expirado");
  if (row.max_uses !== null && row.uses >= row.max_uses) throw new HttpError(410, "invite_exhausted", "Convite esgotado");
  const count = one<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE server_id = ?", server.id)!.n;
  return { code: row.code, server, uses: row.uses, maxUses: row.max_uses, expiresAt: row.expires_at, memberCount: count };
}

