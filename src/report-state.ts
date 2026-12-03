// Which reported items are hidden right now. Apart from reports.ts so repo.ts can ask without an import cycle.
import { REPORT_LIMITS, type ReportKind } from "@annoy/protocol";
import { all, one } from "./db.ts";

const HIDDEN = `SELECT r.item_id FROM content_reports r JOIN servers s ON s.id = r.server_id
  WHERE r.kind = ? %WHERE% GROUP BY r.item_id HAVING COUNT(*) >= COALESCE(s.report_threshold, ${REPORT_LIMITS.thresholdDefault})`;

/** The ids among `ids` that enough people reported. */
export function hiddenAmong(kind: ReportKind, ids: readonly string[]): Set<string> {
  if (!ids.length) return new Set();
  const marks = ids.map(() => "?").join(",");
  return new Set(all<{ item_id: string }>(HIDDEN.replace("%WHERE%", `AND r.item_id IN (${marks})`), kind, ...ids).map((r) => r.item_id));
}

export const isHidden = (kind: ReportKind, id: string) => hiddenAmong(kind, [id]).has(id);

/** SQL that is true when `column` (an item id of `kind` in room `?`) is not hidden; bind the room id. */
export const notHiddenSql = (kind: ReportKind, column: string) =>
  `${column} NOT IN (${HIDDEN.replace("%WHERE%", "AND r.channel_id = ?").replace("r.kind = ?", `r.kind = '${kind}'`)})`;

export function reportThreshold(serverId: string): number {
  return one<{ report_threshold: number | null }>("SELECT report_threshold FROM servers WHERE id = ?", serverId)?.report_threshold ?? REPORT_LIMITS.thresholdDefault;
}
