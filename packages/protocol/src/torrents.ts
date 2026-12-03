import type { User } from "./index.ts";

/**
 * full: trackers (seeders, leechers) and peers (metadata of a magnet link, never its content).
 * trackers: only the trackers. off: the server contacts nobody.
 */
export type TorrentNetwork = "full" | "trackers" | "off";
export const TORRENT_NETWORKS: readonly TorrentNetwork[] = ["full", "trackers", "off"];

export interface Torrent {
  id: string;
  channelId: string;
  author: User | null;
  addedAt: string;
  description: string;
  name: string;
  /** Hex. v1 is SHA-1 (btih), v2 is SHA-256 (btmh); a hybrid torrent has both. */
  infoHash: string | null;
  infoHashV2: string | null;
  magnet: string;
  trackers: string[];
  /** Bytes; null while only the magnet link is known. */
  size: number | null;
  fileCount: number | null;
  pieceLength: number | null;
  pieceCount: number | null;
  private: boolean;
  createdBy: string | null;
  createdAt: string | null;
  comment: string | null;
  /** pending: peers are being asked for the metadata. missing: only what the magnet link carries. */
  metadata: "ready" | "pending" | "missing";
  /** GET /channels/:id/torrents/:torrentId/file gives a .torrent. */
  hasFile: boolean;
  /** Highest count among the trackers; null when none answered yet. */
  seeders: number | null;
  leechers: number | null;
  completed: number | null;
  checkedAt: string | null;
  /** Hidden by reports; only moderators of the room still get it. */
  hidden?: boolean;
}

export interface TorrentPage {
  torrents: Torrent[];
  nextOffset: number | null;
  total: number;
}

export interface TorrentFile {
  path: string;
  size: number;
}

export interface TorrentFilePage {
  files: TorrentFile[];
  nextOffset: number | null;
  total: number;
}

export const TORRENT_LIMITS = { fileBytes: 10 * 1024 * 1024, magnetMax: 16_384, descriptionMax: 2000 } as const;
/** Error code of POST /channels/:id/torrents: the trackers carry a passkey; send confirmPrivate after the person agrees twice. */
export const TORRENT_PRIVATE = "torrent_private";
