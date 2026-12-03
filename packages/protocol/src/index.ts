// Shared wire contract between the Annoy server and client.
// The server is the authority; the client uses the same permission
// computation only to decide which controls to show.

import type { TorrentNetwork } from "./torrents.ts";

export const PROTOCOL_VERSION = 2;

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export const Permission = {
  VIEW_CHANNEL: 1 << 0,
  SEND_MESSAGES: 1 << 1,
  MANAGE_MESSAGES: 1 << 2,
  ATTACH_FILES: 1 << 3,
  MENTION_EVERYONE: 1 << 4,
  CONNECT: 1 << 5,
  SPEAK: 1 << 6,
  MUTE_MEMBERS: 1 << 7,
  CREATE_INVITE: 1 << 8,
  KICK_MEMBERS: 1 << 9,
  BAN_MEMBERS: 1 << 10,
  MANAGE_CHANNELS: 1 << 11,
  MANAGE_ROLES: 1 << 12,
  MANAGE_SERVER: 1 << 13,
  ADMINISTRATOR: 1 << 14,
  /** Camera and screen sharing in voice channels. */
  STREAM: 1 << 15,
  /** Add and remove the server's own stickers. */
  MANAGE_STICKERS: 1 << 16,
  /** Call the integrations installed on the server. */
  USE_INTEGRATIONS: 1 << 17,
  /** See torrent rooms; without it the room does not exist for the member. */
  VIEW_TORRENTS: 1 << 18,
  /** Share torrents in the torrent rooms the member sees. */
  ADD_TORRENTS: 1 << 19,
} as const;

export type PermissionName = keyof typeof Permission;

export const ALL_PERMISSIONS = Object.values(Permission).reduce((a, b) => a | b, 0);

export const DEFAULT_EVERYONE_PERMISSIONS =
  Permission.VIEW_CHANNEL |
  Permission.SEND_MESSAGES |
  Permission.ATTACH_FILES |
  Permission.CONNECT |
  Permission.SPEAK |
  Permission.STREAM |
  Permission.CREATE_INVITE |
  Permission.VIEW_TORRENTS |
  Permission.ADD_TORRENTS;

export const PERMISSION_LABELS: Record<PermissionName, string> = {
  VIEW_CHANNEL: "Ver canais",
  SEND_MESSAGES: "Enviar mensagens",
  MANAGE_MESSAGES: "Gerenciar mensagens",
  ATTACH_FILES: "Anexar arquivos",
  MENTION_EVERYONE: "Mencionar @everyone",
  CONNECT: "Conectar em voz",
  SPEAK: "Falar",
  MUTE_MEMBERS: "Silenciar membros",
  CREATE_INVITE: "Criar convites",
  KICK_MEMBERS: "Expulsar membros",
  BAN_MEMBERS: "Banir membros",
  MANAGE_CHANNELS: "Gerenciar canais",
  MANAGE_ROLES: "Gerenciar cargos",
  MANAGE_SERVER: "Gerenciar servidor",
  ADMINISTRATOR: "Administrador",
  STREAM: "Transmitir câmera e tela",
  MANAGE_STICKERS: "Gerenciar figurinhas",
  USE_INTEGRATIONS: "Usar integrações",
  VIEW_TORRENTS: "Ver torrents",
  ADD_TORRENTS: "Adicionar torrents",
};

export function has(perms: number, flag: number): boolean {
  return (perms & Permission.ADMINISTRATOR) !== 0 || (perms & flag) === flag;
}

export interface PermissionInput {
  ownerId: string;
  userId: string;
  everyoneRoleId: string;
  roles: ReadonlyArray<Pick<Role, "id" | "permissions">>;
  memberRoleIds: ReadonlyArray<string>;
  overwrites?: ReadonlyArray<Overwrite>;
}

/** Discord-style resolution: owner > admin > base roles > channel overwrites. */
export function computePermissions(input: PermissionInput): number {
  if (input.userId === input.ownerId) return ALL_PERMISSIONS;
  const memberRoles = new Set([input.everyoneRoleId, ...input.memberRoleIds]);
  let perms = 0;
  for (const role of input.roles) if (memberRoles.has(role.id)) perms |= role.permissions;
  if (perms & Permission.ADMINISTRATOR) return ALL_PERMISSIONS;
  const overwrites = input.overwrites ?? [];
  if (overwrites.length === 0) return perms;

  const everyone = overwrites.find((o) => o.targetType === "role" && o.targetId === input.everyoneRoleId);
  if (everyone) perms = (perms & ~everyone.deny) | everyone.allow;

  let allow = 0;
  let deny = 0;
  for (const o of overwrites) {
    if (o.targetType === "role" && o.targetId !== input.everyoneRoleId && memberRoles.has(o.targetId)) {
      allow |= o.allow;
      deny |= o.deny;
    }
  }
  perms = (perms & ~deny) | allow;

  const member = overwrites.find((o) => o.targetType === "member" && o.targetId === input.userId);
  if (member) perms = (perms & ~member.deny) | member.allow;
  return perms;
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

/**
 * A person's public profile. Annoy accounts: it exists only in the Annoy cloud (usersannoy), read
 * by `User.annoyId`; a server never stores or sends it. Local-mode accounts: the server's own,
 * sent as `User.profile`.
 */
export interface Profile {
  displayName: string;
  avatarUrl: string | null;
  bio?: string;
}

/** Who someone is on this server. Profile attributes (name, photo, bio) are not part of it. */
export interface User {
  id: string;
  /** Local accounts only: the @username on this server. Annoy accounts use their Annoy username. */
  username?: string;
  /** Signs in with an Annoy account. Only sent for the user's own user. */
  global?: boolean;
  /**
   * Annoy public ID (U + 11 characters) of an Annoy account on a server in
   * Annoy-account mode. The app reads the profile (usersannoy) and status
   * (chatannoy) by it. Absent for local accounts.
   */
  annoyId?: string | null;
  /** Local accounts only: the profile this server keeps for them. */
  profile?: Profile;
}

export type Presence = "online" | "idle" | "dnd" | "offline";

export interface ServerSummary {
  id: string;
  name: string;
  iconUrl: string | null;
  /** Cover at the top of the channel list (POST /servers/:id/banner); absent on servers without `serverBanners`. */
  bannerUrl?: string | null;
  ownerId: string;
}

/** One of a server's own stickers. `url` is public, so it shows in DMs and other servers too. */
export interface ServerSticker {
  id: string;
  name: string;
  url: string;
}

export interface ServerStickerList {
  stickers: ServerSticker[];
  /** How many stickers this server may have. */
  limit: number;
}

/** GET /api/stickers/:id (no sign-in): the sticker and the server it comes from. */
export interface PublicSticker extends ServerSticker {
  server: { id: string; name: string; iconUrl: string | null };
}

export interface ServerSummaryPage {
  servers: ServerSummary[];
  nextCursor: string | null;
  total: number;
}

export type ChannelType = "category" | "text" | "voice" | "dm" | "files" | "code" | "theater" | "song" | "torrent";

/** Channel types people join with voice (theater rooms also stream and watch together). */
export const VOICE_CHANNEL_TYPES: readonly ChannelType[] = ["voice", "theater"];
export const isVoiceChannel = (type: ChannelType) => VOICE_CHANNEL_TYPES.includes(type);
/** What a category holds: any room, only text-like rooms (text, files, code, song, torrent) or only voice rooms (voice, theater). */
export type CategoryKind = "mixed" | "text" | "voice";
export const CATEGORY_KINDS: readonly CategoryKind[] = ["mixed", "text", "voice"];
export const categoryAccepts = (kind: CategoryKind | undefined, type: ChannelType) =>
  type !== "category" && (!kind || kind === "mixed" || (kind === "voice") === isVoiceChannel(type));
/** Channel types with a message history (a files channel is one where every message carries files). */
export const MESSAGE_CHANNEL_TYPES: readonly ChannelType[] = ["text", "dm", "files", "theater", "song"];
export const hasMessages = (type: ChannelType) => MESSAGE_CHANNEL_TYPES.includes(type);
/** Temporary voice rooms vanish this long after creation if nobody ever joins. */
export const TEMP_ROOM_IDLE_MS = 10 * 60 * 1000;

export interface Overwrite {
  targetId: string;
  targetType: "role" | "member";
  allow: number;
  deny: number;
}

export interface Channel {
  id: string;
  serverId: string | null;
  type: ChannelType;
  name: string;
  topic: string;
  parentId: string | null;
  position: number;
  overwrites: Overwrite[];
  /** Temporary voice room: deleted when everyone leaves, or after 10 minutes if nobody joins. */
  temporary?: boolean;
  /** New messages are deleted automatically after this long (set by the server admins). Absent: permanent. */
  messageTtlMs?: number;
  /** Categories only: which rooms they take. Absent: mixed. */
  categoryKind?: CategoryKind;
  /** Torrent rooms: how far this server talks to the torrent network for the room. */
  torrentNetwork?: TorrentNetwork;
  /** Torrent rooms: who created it; only they and the server owner change torrentNetwork. */
  createdBy?: string;
}

/** Lifetimes the server admins can choose for a text channel: 1 hour, 1 day, 7 days. */
export const MESSAGE_TTLS = [3_600_000, 86_400_000, 604_800_000] as const;

export interface DmChannel {
  id: string;
  recipients: User[];
  lastMessageId: string | null;
}

export interface Role {
  id: string;
  serverId: string;
  name: string;
  color: string | null;
  permissions: number;
  position: number;
}

export interface Member {
  user: User;
  nick: string | null;
  roleIds: string[];
  joinedAt: string;
  presence: Presence;
}

export interface Attachment {
  id: string;
  filename: string;
  size: number;
  contentType: string;
  url: string;
  /** Hidden by reports: only moderators of the room can still open it. */
  hidden?: boolean;
}

export interface ChannelFile {
  attachment: Attachment;
  message: Message;
}

export interface ChannelFilePage {
  files: ChannelFile[];
  nextOffset: number | null;
  total: number;
}

export interface Message {
  sharedBy?: string;
  expiresAt?: string | null;
  id: string;
  channelId: string;
  author: User;
  content: string;
  createdAt: string;
  editedAt: string | null;
  replyToId: string | null;
  attachments: Attachment[];
  mentionIds: string[];
  mentionsEveryone: boolean;
  /** `emoji` is a single emoji or the public link of a sticker. */
  reactions?: { emoji: string; userIds: string[] }[];
  /** Written by an integration installed on the server; shown as the author. `author` is who called it. */
  integration?: MessageIntegration | null;
  /** The author sent it without link previews, or someone removed them. */
  previewsOff?: boolean;
}
export interface MessageIntegration { id: string; name: string; iconUrl: string | null }
/** An integration installed on a server (GET /servers/:id/integrations). The API key never leaves the server. */
export interface ServerIntegration {
  integration: import("./integrations.ts").StoreIntegration;
  settings: import("./integrations.ts").IntegrationSettings;
  hasKey: boolean;
  installedAt: string;
}

export interface MessageWindow {
  items: Message[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
}
export interface ChannelReadState { channelId: string; messageId: string | null; updatedAt: string; unread?: { count:number; mention:boolean } }
export interface PinnedMessage { message: Message; pinnedBy: User; pinnedAt: string }
export interface PinnedMessagePage {items:PinnedMessage[];nextCursor:string|null}

export const PROFILE_FIELD_KINDS=["linkedin","instagram","facebook","twitter","github","youtube","website","email","phone"] as const;
export type ProfileFieldKind=typeof PROFILE_FIELD_KINDS[number];
export type ProfileAudience="self"|"friends"|"community";
export interface ProfileField {kind:ProfileFieldKind;value:string;audience:ProfileAudience}
export interface ActivityHistoryEntry {id:string;kind:UserActivity["kind"];provider:UserActivity["provider"];name:string;startedAt:string;endedAt:string|null}
/** Who sees the linked Steam account on the profile (and so the games in common and the lobby to join). */
export type SteamAudience = "self" | "friends" | "community";
export interface SteamProfileLink { steamId: string; profileUrl: string; personaName?: string; avatarUrl?: string; audience?: SteamAudience }
export interface SteamCommonGames {
  status: "ok" | "hidden" | "not_linked" | "unavailable" | "private";
  who?: "you" | "them";
  total?: number;
  games?: { appId: string; name: string; mine: number; theirs: number }[];
}
export interface ProfileDetails {
  user:User;
  /** The Annoy account's Steam, when its owner shows it to this viewer (Annoy accounts only). */
  steam?: SteamProfileLink | null;
  fields:ProfileField[];
  hasPrivateFields:boolean;
  history:{enabled:boolean;visibility:"visible"|"private"|"disabled";entries:ActivityHistoryEntry[]};
}

/** Shared validation for client previews and server writes. No private values belong to User. */
export function normalizeProfileField(kind:ProfileFieldKind,raw:string):string {
  const value=raw.trim();if(!value)return "";
  if(value.length>2048)throw new Error("O contato deve ter no máximo 2.048 caracteres.");
  if(kind==="email"){
    if(value.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))throw new Error("Informe um e-mail válido.");
    const at=value.lastIndexOf("@");return value.slice(0,at)+"@"+value.slice(at+1).toLowerCase();
  }
  if(kind==="phone") {if(!/^\+[1-9]\d{7,14}$/.test(value))throw new Error("Use telefone internacional, por exemplo +5511999999999.");return value;}
  const hosts:Partial<Record<ProfileFieldKind,readonly string[]>>={linkedin:["linkedin.com"],instagram:["instagram.com"],facebook:["facebook.com"],twitter:["x.com","twitter.com"],github:["github.com"],youtube:["youtube.com","youtu.be"]};
  const prefixes:Partial<Record<ProfileFieldKind,string>>={linkedin:"https://www.linkedin.com/in/",instagram:"https://www.instagram.com/",facebook:"https://www.facebook.com/",twitter:"https://x.com/",github:"https://github.com/",youtube:"https://www.youtube.com/@"};
  const candidate=/^@?[\w-]+$/.test(value)&&prefixes[kind]?prefixes[kind]+value.replace(/^@/,""):value;
  let url:URL;try{url=new URL(/^[a-z][a-z\d+.-]*:/i.test(candidate)?candidate:`https://${candidate}`);}catch{throw new Error("Informe um link HTTPS válido.");}
  if(url.protocol!=="https:"||url.username||url.password||!url.hostname.includes("."))throw new Error("Use HTTPS, sem credenciais no link.");
  const allowed=hosts[kind];if(allowed&&!allowed.some(host=>url.hostname===host||url.hostname.endsWith(`.${host}`)))throw new Error("O link não pertence à plataforma escolhida.");
  return url.toString();
}

export interface Invite {
  code: string;
  server: ServerSummary;
  uses: number;
  maxUses: number | null;
  expiresAt: string | null;
  memberCount: number;
}

export type RelationshipStatus = "friend" | "incoming" | "outgoing";

export interface Relationship {
  /** Friend nickname given by this user; private to its author. */
  nickname?: string;
  user: User;
  status: RelationshipStatus;
}

export interface VoiceState {
  userId: string;
  serverId: string;
  channelId: string;
  selfMute: boolean;
  selfDeaf: boolean;
  serverMute: boolean;
  speaking: boolean;
  /** Sharing a camera. */
  video: boolean;
  /** Sharing a screen or window. */
  screen: boolean;
  screenQuality?: { height: number; fps: number; width?: number };
}

/** What a producer carries; one camera and one screen per user at most. */
/** "screen_audio" is the sound shared together with a screen (Windows). */
export type MediaSource = "mic" | "camera" | "screen" | "screen_audio";

export interface Ban {
  user: User;
  reason: string;
}

/** Full view of one server for the requesting member. */
export interface ServerState {
  server: ServerSummary;
  channels: Channel[];
  roles: Role[];
  members: Member[];
  membersNextCursor?: string | null;
  membersTotal?: number;
  voiceStates: VoiceState[];
  /** Server-level permissions of the requesting member. */
  permissions: number;
}

export interface MemberPage {
  members: Member[];
  nextCursor: string | null;
  total: number;
}

// ---------------------------------------------------------------------------
// Discord import (official bot API)
// ---------------------------------------------------------------------------

export interface ImportGuild {
  id: string;
  name: string;
  iconUrl: string | null;
}

export interface ImportGuildList {
  bot: { id: string; username: string };
  /** OAuth link that adds the bot with read-only access (view + history). */
  inviteUrl: string;
  guilds: ImportGuild[];
}

export interface ImportRole {
  id: string;
  name: string;
  color: string | null;
  position: number;
  /** Bot/integration roles; usually not worth importing. */
  managed: boolean;
}

export type ImportChannelKind = "category" | "text" | "voice" | "unsupported";

export interface ImportChannel {
  id: string;
  name: string;
  kind: ImportChannelKind;
  /** Discord's own label, e.g. "anúncios" or "fórum", for unsupported kinds. */
  label: string;
  parentId: string | null;
  /** Display order matching the Discord sidebar. */
  order: number;
  overwriteCount: number;
}

export interface ImportStructure {
  guild: ImportGuild;
  roles: ImportRole[];
  channels: ImportChannel[];
}

export type ImportTarget = { kind: "new"; name: string } | { kind: "existing"; serverId: string };

export interface ImportRequest {
  token: string;
  guildId: string;
  target: ImportTarget;
  roleIds: string[];
  /** Channels and categories to recreate. */
  channelIds: string[];
  overwrites: boolean;
}

/** Structure, roles and permissions only: messages of other people are never imported. */
export type ImportPhase = "structure" | "done" | "failed" | "cancelled";

export interface ImportJob {
  id: string;
  serverId: string | null;
  guildName: string;
  phase: ImportPhase;
  channelsDone: number;
  channelsTotal: number;
  warnings: string[];
  error: string | null;
}

export type RegistrationMode = "open" | "invite" | "closed";

export interface InstanceInfo {
  /** Exclusive authentication policy; older hosts may omit it. */
  accountMode?: "global" | "local";
  name: string;
  version: string;
  /** Oldest client version this server accepts. Older hosts omit it. */
  minClientVersion?: string;
  protocol: number;
  /** True when sign-up is possible at all (open, or with an invite). */
  registrationOpen: boolean;
  registration: RegistrationMode;
  /** "Entrar com Discord" (OAuth2) is configured on this instance. */
  discordLogin: boolean;
  /**
   * This server's Annoy Global ID when Annoy accounts can log in here; null
   * when the host turned Global off or it isn't reachable. Older servers omit it.
   */
  globalServerId?: string | null;
}

/** Proof of an Annoy account for one server (Annoy-api-global DESIGN.md). */
export interface GlobalProof {
  /** This account's identity on this server: an Ed25519 public key (JWK "x"). */
  identity: string;
  /** From POST /auth/global/challenge. */
  challenge: string;
  /** Ed25519 signature over "annoy-login:<challenge>", base64url. */
  signature: string;
  /** Blind token from Annoy Global, bound to this server and identity. */
  token: { kid: string; message: string; signature: string };
  /** Global's signature that this identity belongs to the account with this public ID. */
  attestation?: { publicId: string; expires: number; signature: string };
}

export interface GlobalLogin extends GlobalProof {
  /** First time on a server that creates accounts by invite. No name: the @username and profile are the Annoy account's. */
  inviteCode?: string;
}

export interface DiscordLoginBegin {
  /** Discord's authorize page, opened in the system browser. */
  url: string;
  /** Secret the client polls with; never shown to Discord. */
  handoff: string;
  /** Must be registered under OAuth2 > Redirects in the Discord developer portal. */
  redirectUri: string;
}

export type DiscordLoginPoll =
  | { status: "pending" }
  /** `auth` is null when linking Discord to an account that is already signed in. */
  | { status: "done"; auth: AuthResponse | null; user: User }
  | { status: "error"; message: string };

/** Private connection information: returned only to the account owner. */
export interface SteamConnectionStatus {
  /** personaName is the public Steam display name; absent on older servers or while Steam has not answered. */
  connection: { steamId: string; profileUrl: string; personaName?: string; avatarUrl?: string; audience?: SteamAudience } | null;
  onlineActivityAvailable: boolean;
}
export interface SteamLinkBegin { url: string; handoff: string }
export type SteamLinkPoll =
  | { status: "pending" }
  | { status: "done"; connection: NonNullable<SteamConnectionStatus["connection"]> }
  | { status: "error"; message: string };

// ---------------------------------------------------------------------------
// Instance administration (the person hosting the instance)
// ---------------------------------------------------------------------------

export interface InstanceSettings {
  registration: RegistrationMode;
  /** null = unlimited */
  maxServersPerUser: number | null;
  maxUploadMb: number;
}

export interface AdminUser {
  user: User;
  /** Shown name and @username: local accounts from this server, Annoy accounts read from usersannoy. */
  name: string;
  handle: string;
  createdAt: string;
  isAdmin: boolean;
  bannedAt: string | null;
  banReason: string;
  serverCount: number;
  discordLinked: boolean;
  imported: boolean;
}

export interface AdminServer {
  server: ServerSummary;
  owner: User | null;
  memberCount: number;
  channelCount: number;
  createdAt: string;
}

export interface SignupInvite {
  code: string;
  uses: number;
  maxUses: number | null;
  expiresAt: string | null;
  createdAt: string;
  createdBy: User | null;
}

export interface AdminOverview {
  settings: InstanceSettings;
  userCount: number;
  serverCount: number;
  messageCount: number;
  uploadsBytes: number;
  /** Estimated Cloudflare SFU egress this month; null with the built-in backend. */
  voiceUsage: VoiceUsage | null;
}

/** Server updates, run by the "updater" Compose service next to the server. */
export interface UpdateStatus {
  current: string;
  /** Newest published server release; null when GitHub can't be reached. */
  latest: string | null;
  /** The updater is running and answering; without it, nothing below applies. */
  available: boolean;
  auto: boolean;
  /** Image tag followed (ANNOY_VERSION): "latest", or "0.7" to stay on 0.7.x. */
  channel: string | null;
  intervalHours: number | null;
  lastCheck: string | null;
  lastError: string | null;
  updating: boolean;
  deployment?: {
    protocol: number;
    phase: string;
    currentVersion: string;
    targetVersion: string | null;
    waitingConnections: number;
    operationId: string | null;
  };
}

export interface VoiceUsage {
  /** UTC month, "YYYY-MM". */
  month: string;
  bytes: number;
  /** 0 = no budget. */
  limitBytes: number;
  /** "video_off": cameras and screens are paused; "off": voice is paused too. */
  level: "ok" | "video_off" | "off";
}

// ---------------------------------------------------------------------------
// REST payloads
// ---------------------------------------------------------------------------

export interface AuthResponse {
  token: string;
  user: User;
}

export interface ApiError {
  error: string;
  message: string;
}

/** Ephemeral, opt-in desktop metadata; sent only to confirmed friends. No paths or tokens. */
export interface UserActivity {
  kind: "game" | "music" | "development" | "video" | "generic";
  provider: "steam" | "spotify" | "apple-music" | "vscode" | "intellij" | "dbeaver" | "ssms" | "visual-studio" | "annoy-screen" | "system-media";
  name: string;
  artist?: string;
  album?: string;
  appId?: string;
  startedAt?: number;
  /** Small JPEG thumbnail, or an official Steam artwork URL. Ephemeral, like activity. */
  artwork?: string;
  file?: string;
  project?: string;
  language?: string;
  /** A Steam lobby the person is in; whoever sees their Steam account can join it. Annoy account presence only. */
  lobbyId?: string;
}
export interface MessageSearchPage {
  items: { message: Message; channelName: string; serverId: string | null }[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------

export type VoiceMethod =
  | "join"
  | "createTransport"
  | "connectTransport"
  | "produce"
  | "consume"
  | "resumeConsumer"
  /** Pauses one received track while keeping it available for resumeConsumer. */
  | "pauseConsumer"
  | "getProducers"
  | "closeProducer"
  /** Stops receiving one track (mediasoup); "unsubscribe" is the Cloudflare one. */
  | "closeConsumer"
  | "unsubscribe"
  // Cloudflare Realtime SFU backend (WebRTC negotiated through this server):
  | "publish"
  | "subscribe"
  | "renegotiate"
  /** Takes back a Cloudflare session after a reconnect or a server restart, without renegotiating media. */
  | "resume"
  | "leave";

/** Where voice media flows: the built-in mediasoup SFU, or Cloudflare's Realtime SFU (works behind CGNAT). */
export type VoiceBackend = "builtin" | "cloudflare";

export interface DirectCall { callerDeviceId?: string; calleeDeviceId?: string; id: string; callerId: string; calleeId: string; video: boolean; status: "ringing" | "active" | "ended"; reason?: string; iceServers?: { urls: string | string[]; username?: string; credential?: string }[] }

export type ClientOp =
  | { op: "identify"; clientVersion?: string; features?: string[]; deviceId?: string; token: string; presence?: Presence }
  | { op: "heartbeat" }
  | { op: "presence"; idle: boolean; status?: Presence }
  | { op: "call"; deviceId: string; callId: string; action: "accept" | "reject" | "end" | "signal"; signal?: { description?: { type: "offer" | "answer"; sdp: string }; candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } } }
  | { op: "activity"; activities: UserActivity[] }
  | { op: "typing"; channelId: string }
  | { op: "voice_state"; selfMute: boolean; selfDeaf: boolean; screenQuality?: { height: number; fps: number; width?: number } }
  /** Client-measured speaking state; only used where the SFU can't measure levels (Cloudflare). */
  | { op: "speaking"; speaking: boolean }
  | { op: "voice"; id: number; method: VoiceMethod; data: Record<string, unknown> };

export type GatewayEvent =
  | {
      t: "READY";
      d: {
        user: User;
        servers: ServerSummary[];
        dms: DmChannel[];
        relationships: Relationship[];
        presences: Record<string, Presence>;
        activities?: Record<string, UserActivity[]>;
        instance: { isAdmin: boolean; registration: RegistrationMode; voiceBackend: VoiceBackend; activityArtwork?: boolean; steamConnection?: boolean; serverOwnership?: boolean; developmentActivity?: boolean; directCalls?: boolean; socialProfiles?: boolean; groupActivity?: boolean; reactions?: boolean; /** A reaction can be a sticker link (POST /channels/:id/messages/:messageId/reactions). */ stickerReactions?: boolean; serverIcons?: boolean; /** Servers can have a fixed cover image (POST /servers/:id/banner, PATCH bannerUrl: null). */ serverBanners?: boolean; gifSearch?: boolean; /** Servers have their own sticker packs (/servers/:id/stickers). */ serverStickers?: boolean; presenceStatus?: boolean; manualPresence?: boolean; channelTypes?: boolean; /** POST /channels/:id/move reorders rooms; names are unique per type and place. */ channelOrder?: boolean; /** Torrent rooms: /channels/:id/torrents. */ torrents?: boolean; /** Reports of files and torrents: POST /channels/:id/reports, /servers/:id/reports. */ contentReports?: boolean; /** Categories can take only text or only voice rooms (Channel.categoryKind). */ categoryKinds?: boolean; codeChannels?: boolean; historyWindow?: boolean; messagePins?: boolean; /** Store integrations installed per server (/servers/:id/integrations). */ integrations?: boolean; /** Link cards: GET /channels/:id/messages/:messageId/previews and friends. */ linkPreviews?: boolean; /** PUT /servers/:id/read-state marks every visible channel read without fetching messages. */ serverReadState?: boolean; profileDetails?: boolean; extendedActivity?: boolean; /** Friends, DMs, status and direct calls live in the Annoy cloud, not on this server (TODO item 1). */ annoySocial?: boolean };
      };
    }
  | { t: "HEARTBEAT_ACK"; d: null }
  | { t: "SERVER_CREATE"; d: ServerSummary }
  | { t: "SERVER_UPDATE"; d: ServerSummary }
  /** Integrations of a server were installed, changed or removed: read /servers/:id/integrations again. */
  | { t: "SERVER_INTEGRATIONS_UPDATE"; d: { serverId: string } }
  | { t: "SERVER_REMOVE"; d: { serverId: string } }
  /** Structure, roles or permissions changed: refetch GET /servers/:id. */
  | { t: "SERVER_REFRESH"; d: { serverId: string } }
  | { t: "MESSAGE_CREATE"; d: Message }
  | { t: "MESSAGE_UPDATE"; d: Message }
  | { t: "MESSAGE_DELETE"; d: { channelId: string; messageId: string } }
  | { t: "CHANNEL_READ_STATE"; d: { userId: string; state: ChannelReadState } }
  | { t: "CHANNEL_PIN_UPDATE"; d: { channelId: string; message: PinnedMessage | null; messageId: string } }
  | { t: "TYPING_START"; d: { channelId: string; userId: string } }
  | { t: "PRESENCE_UPDATE"; d: { userId: string; presence: Presence } }
  | { t: "ACTIVITY_UPDATE"; d: { userId: string; activities: UserActivity[] } }
  | { t: "USER_UPDATE"; d: User }
  | { t: "PROFILE_INVALIDATE"; d: {userId:string} }
  | { t: "VOICE_STATE_UPDATE"; d: { userId: string; serverId: string; state: VoiceState | null } }
  | { t: "VOICE_NEW_PRODUCER"; d: { channelId: string; producerId: string; userId: string; kind: "audio" | "video"; source: MediaSource } }
  | { t: "VOICE_PRODUCER_CLOSED"; d: { producerId: string } }
  | { t: "VOICE_KICKED"; d: { reason: string } }
  | { t: "VOICE_REPLY"; d: { id: number; ok: true; data: unknown } | { id: number; ok: false; message: string } }
  | { t: "DM_CREATE"; d: DmChannel }
  | { t: "CALL_UPDATE"; d: DirectCall }
  | { t: "CALL_SIGNAL"; d: { callId: string; signal: { description?: { type: "offer" | "answer"; sdp: string }; candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } } } }
  | { t: "RELATIONSHIP_UPDATE"; d: Relationship }
  | { t: "RELATIONSHIP_REMOVE"; d: { userId: string } }
  | { t: "INVALID_SESSION"; d: { reason: string } }
  | { t: "IMPORT_PROGRESS"; d: ImportJob }
  | { t: "PLAYBACK_UPDATE"; d: PlaybackState }
  /** A torrent room changed (added, removed, metadata or seeders): read its list again. */
  | { t: "TORRENTS_UPDATE"; d: { channelId: string } }
  /** Sent to a server's moderators when its reports change: read GET /servers/:id/reports again. */
  | { t: "REPORTS_UPDATE"; d: { serverId: string } }
  /** A code channel's files (`paths`) or Git state changed. */
  | { t: "CODE_UPDATE"; d: { channelId: string; repo: CodeRepo; paths: string[]; by: string | null } };

// ---------------------------------------------------------------------------
// Theater and song rooms: one shared, synced playback per channel
// ---------------------------------------------------------------------------

/** "file" is an upload to this server, "direct" a media URL, "youtube" and "site" play in an embedded page. */
export type PlaybackKind = "file" | "direct" | "youtube" | "site";

export interface PlaybackItem {
  id: string;
  url: string;
  title: string;
  kind: PlaybackKind;
  addedBy: string;
  addedAt: string;
}

export interface PlaybackState {
  channelId: string;
  queue: PlaybackItem[];
  currentId: string | null;
  paused: boolean;
  /** Seconds into the current item at `updatedAt`; while playing, add the time elapsed since. */
  position: number;
  /** Server clock (ms since epoch) when `position` was taken. */
  updatedAt: number;
  /** Server clock when this state was sent, to correct for the viewer's clock offset. */
  serverTime: number;
  /** Advance to the next item when the current one ends. */
  autoplay: boolean;
  /** Song rooms: lower the music while people in the listener's call talk. Absent on servers that predate it. */
  ducking?: boolean;
  /** Song rooms: mix each track into the next like a DJ. Absent on servers that predate it. */
  dj?: boolean;
  /** The transition DJ mode uses; "auto" picks a different one per track. */
  djStyle?: DjStyle;
  /** Song rooms: who is listening right now (POST /channels/:id/playback/listen). Absent on servers that predate it. */
  listeners?: string[];
  /** Song rooms: a finished track leaves the queue for `history` (set by whoever manages the room). Absent on servers that predate it. */
  removePlayed?: boolean;
  /** Song rooms with removePlayed: the tracks that left the queue, newest first (at most PLAYBACK_HISTORY_MAX). */
  history?: PlaybackHistoryItem[];
  /** Song rooms: random mode (set by whoever manages the room). The queue keeps its order; the next track is drawn from those not played yet. Absent on servers that predate it. */
  shuffle?: boolean;
  /** Song rooms in random mode: the track that plays next, drawn ahead so every listener (and the DJ) knows it. */
  upNextId?: string | null;
  /** Song rooms in random mode: the tracks played in this round, oldest first; "previous" goes back through them. */
  played?: string[];
  /** Song rooms: the queue order before "shuffleQueue", which "unshuffle" puts back; null while the queue is in its own order. */
  originalOrder?: string[] | null;
}
/** What adding to the queue answers: the room, and for a playlist how many tracks went in and how many found no room. */
export interface PlaybackAddResult extends PlaybackState { added?: number; skipped?: number }
export interface PlaybackHistoryItem extends PlaybackItem { playedAt: string }
export const PLAYBACK_HISTORY_MAX = 50;
/** The most tracks a room's queue holds. */
export const PLAYBACK_QUEUE_MAX = 200;

export type DjStyle = "auto" | "smooth" | "filter" | "echo" | "brake" | "bassswap" | "riser";
export const DJ_STYLES: readonly DjStyle[] = ["auto", "smooth", "filter", "echo", "brake", "bassswap", "riser"];

export type PlaybackAction =
  | { op: "add"; url: string; title?: string; uploadId?: string }
  | { op: "remove"; itemId: string }
  | { op: "play"; itemId?: string }
  | { op: "pause"; position: number }
  | { op: "seek"; position: number }
  | { op: "next" }
  | { op: "ended"; itemId: string }
  | { op: "move"; itemId: string; index: number }
  | { op: "autoplay"; value: boolean }
  | { op: "ducking"; value: boolean }
  | { op: "dj"; value: boolean; style?: DjStyle }
  /** Needs Manage channels. */
  | { op: "removePlayed"; value: boolean }
  /** Back to the track before: the last played one (removePlayed) or the one above in the queue. */
  | { op: "previous" }
  /** A played track back at the end of the queue. Anyone who may add. */
  | { op: "requeue"; itemId: string }
  /** Random mode on or off. Needs Manage channels. */
  | { op: "shuffle"; value: boolean }
  /** Shuffles the tracks after the current one, keeping the order before for "unshuffle". Needs Manage channels. */
  | { op: "shuffleQueue" }
  /** The queue back in its order before "shuffleQueue". Needs Manage channels. */
  | { op: "unshuffle" };

/** The track after the current one: the drawn one in random mode, else the next in the queue. */
export function nextInQueue(state: Pick<PlaybackState, "queue" | "currentId" | "shuffle" | "upNextId">): PlaybackItem | null {
  if (state.shuffle) return state.queue.find((i) => i.id === state.upNextId) ?? null;
  const index = state.queue.findIndex((i) => i.id === state.currentId);
  return index >= 0 ? state.queue[index + 1] ?? null : null;
}

/** Where the current item should be right now, in seconds. */
export function playbackPosition(state: PlaybackState, clockOffsetMs = 0): number {
  if (state.paused || !state.currentId) return state.position;
  return state.position + Math.max(0, Date.now() + clockOffsetMs - state.updatedAt) / 1000;
}

// ---------------------------------------------------------------------------
// Code channels: a server-side working copy of an external Git repository
// ---------------------------------------------------------------------------

export interface CodeRepo {
  channelId: string;
  /** Remote URL (https only, never a host on this server's network); null until someone links one. */
  url: string | null;
  status: "empty" | "cloning" | "ready" | "error";
  error: string | null;
  branch: string | null;
  head: string | null;
}

export interface CodeEntry {
  path: string;
  type: "file" | "dir";
  size: number;
}

export interface CodeFile {
  path: string;
  content: string;
  /** Hash of `content`; send it back when saving so concurrent edits are detected. */
  hash: string;
  binary: boolean;
}

export interface CodeStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Two-letter `git status --porcelain` codes, e.g. " M", "??", "A ". */
  files: { path: string; code: string }[];
  branches: string[];
  log: { hash: string; subject: string; author: string; date: string }[];
}

export type GatewayEventType = GatewayEvent["t"];
export type GatewayEventOf<T extends GatewayEventType> = Extract<GatewayEvent, { t: T }>;

// ---------------------------------------------------------------------------
// Mentions
// ---------------------------------------------------------------------------

const USER_MENTION = /<@([0-9a-z]+)>/g;

export function parseMentions(content: string): { userIds: string[]; everyone: boolean } {
  const ids = new Set<string>();
  for (const m of content.matchAll(USER_MENTION)) if (m[1]) ids.add(m[1]);
  return { userIds: [...ids], everyone: /(^|\s)@(everyone|here)\b/.test(content) };
}

export const LIMITS = {
  usernameMin: 2,
  usernameMax: 32,
  passwordMin: 8,
  messageMax: 4000,
  nameMax: 100,
  topicMax: 1024,
  attachmentsPerMessage: 10,
} as const;

export * from "./integrations.ts";
export * from "./link-preview.ts";
export * from "./torrents.ts";
export * from "./reports.ts";
