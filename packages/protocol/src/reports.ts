import type { User } from "./index.ts";

/**
 * Reports of shared files and torrents (decided 2026-12-03): any member who sees the room can
 * report an item; after `threshold` different people do, it is hidden from everyone but the
 * moderators (MANAGE_MESSAGES in the room) until one of them keeps or removes it.
 */
export type ReportKind = "file" | "torrent";
export type ReportReason = "copyright" | "malware" | "illegal" | "other";
export const REPORT_REASONS: readonly ReportReason[] = ["copyright", "malware", "illegal", "other"];
export const REPORT_LIMITS = { detailsMax: 500, thresholdMin: 1, thresholdMax: 100, thresholdDefault: 5 } as const;

/** POST /channels/:id/reports. Error code `report_exists` when the person already reported it. */
export interface ReportBody {
  kind: ReportKind;
  /** Attachment id in a files room, torrent id in a torrent room. */
  itemId: string;
  reason: ReportReason;
  details?: string;
}
export const REPORT_EXISTS = "report_exists";

export interface Report {
  /** Moderators and the server owner see who reported (decided 2026-12-03). */
  reporter: User | null;
  reason: ReportReason;
  details: string;
  createdAt: string;
}

export interface ReportedItem {
  kind: ReportKind;
  channelId: string;
  channelName: string;
  itemId: string;
  /** The message that carries the file; null for a torrent. */
  messageId: string | null;
  name: string;
  size: number | null;
  /** Download link of a file (only moderators may open a hidden one); null for a torrent. */
  url: string | null;
  author: User | null;
  addedAt: string;
  hidden: boolean;
  reports: Report[];
}

/** GET /servers/:id/reports: the items of the rooms where the person is a moderator, newest report first. */
export interface ReportList {
  threshold: number;
  items: ReportedItem[];
}

/** POST /servers/:id/reports/resolve. keep: the reports go away and the item shows again. remove: the item is deleted. */
export interface ReportResolveBody {
  kind: ReportKind;
  itemId: string;
  action: "keep" | "remove";
}
