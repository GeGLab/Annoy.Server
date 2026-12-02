// Link cards of the channels. This server reads the linked sites (decided 2026-12-02), so nobody who
// reads a channel shows their address to them; the pictures are kept here, re-encoded, too.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { COVER_MIN_WIDTH, previewableLinks, previewVaries, readIco, resolveLink, type LinkFetch, type LinkPreview } from "@annoy/protocol";
import sharp from "sharp";
import { config } from "./config.ts";
import { all, one, run } from "./db.ts";
import { HttpError, notFound } from "./errors.ts";
import { secretId } from "./ids.ts";
import { createLinkFetch } from "./link-fetch.ts";

const directory = join(config.dataDir, "link-previews");
export const PREVIEW_IMAGE = /^[a-f0-9]{32}$/;
const FRESH_MS = 24 * 3_600_000;
/** A site that gave nothing (or was down) is asked again sooner. */
const FRESH_EMPTY_MS = 3_600_000;
const KEEP_MS = 7 * 24 * 3_600_000;
const IMAGE_MAX = 8 * 1024 * 1024;
const PARALLEL = 6;
const PER_MINUTE = 120;

let get: LinkFetch = createLinkFetch();
/** Tests only: no real site is asked. */
export const setLinkFetch = (next: LinkFetch) => { get = next; };

// At most a few sites at once, whoever asks.
let active = 0;
const waiting: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (active >= PARALLEL) await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

const asked = new Map<string, { at: number; count: number }>();
function limit(userId: string): void {
  const time = Date.now();
  if (asked.size > 5000) for (const [id, b] of asked) if (time - b.at >= 60_000) asked.delete(id);
  const bucket = asked.get(userId);
  if (!bucket || time - bucket.at >= 60_000) asked.set(userId, { at: time, count: 1 });
  else if (++bucket.count > PER_MINUTE) throw new HttpError(429, "resource_limit", "Limite de prévias de links. Tente de novo em um minuto.");
}

/** The picture re-encoded as WebP; its name is its content, so the same picture is one file. */
async function keepImage(url: string | null, size: number): Promise<{ id: string; width: number } | null> {
  if (!url) return null;
  const res = await get(url, { accept: "image/webp,image/png,image/jpeg,image/gif", body: (type) => (/^image\/(png|jpe?g|gif|webp|avif|x-icon|vnd\.microsoft\.icon)\b/i.test(type) ? IMAGE_MAX : 0) });
  if (!res || res.status !== 200 || !res.body.length || res.body.length >= IMAGE_MAX) return null;
  try {
    const ico = /icon/i.test(res.type) ? readIco(res.body) : null;
    const image = ico && "rgba" in ico ? sharp(ico.rgba, { raw: { width: ico.width, height: ico.height, channels: 4 } }) : sharp(ico ? ico.png : res.body, { limitInputPixels: 40_000_000, animated: true });
    const meta = await image.metadata();
    if (!meta.format || !["png", "jpeg", "gif", "webp", "heif", "raw"].includes(meta.format) || (meta.pages ?? 1) > 200) return null;
    const bytes = await image.rotate().resize(size, size, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82, loop: 0 }).toBuffer();
    const id = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
    await mkdir(directory, { recursive: true });
    // Whole or absent: another process of this server may read it at any time.
    const temporary = join(directory, `${secretId()}.tmp`);
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await rename(temporary, join(directory, `${id}.webp`));
    return { id, width: meta.width ?? 0 };
  } catch {
    return null;
  }
}

async function fetchPreview(url: string, country: string | null): Promise<LinkPreview | null> {
  const found = await resolveLink(url, get, country);
  if (!found) return null;
  const [image, icon, frame, background] = await Promise.all([keepImage(found.imageUrl, found.preview.kind === "image" ? 1600 : 960), keepImage(found.iconUrl, 128), keepImage(found.frameUrl ?? null, 224), keepImage(found.backgroundUrl ?? null, 640)]);
  if (found.preview.kind === "image" && !image) return null;
  const path = (kept: { id: string } | null) => (kept ? `/api/link-previews/${kept.id}.webp` : null);
  return { ...found.preview, ...(found.preview.kind === "page" && image && image.width < COVER_MIN_WIDTH && { small: true as const }), image: path(image), icon: path(icon), ...(frame && { frame: path(frame) }), ...(background && { background: path(background) }) };
}

const keyOf = (url: string) => createHash("sha256").update(url).digest("hex");
const pending = new Map<string, Promise<LinkPreview | null>>();

/** The card of one link: the kept one while fresh, else the site is read again. */
export async function previewOf(url: string, userId: string, country: string | null = null): Promise<LinkPreview | null> {
  const key = keyOf(country && previewVaries(url) ? `${url}\n${country}` : url);
  const row = one<{ data: string | null; fetched_at: number }>("SELECT data, fetched_at FROM link_previews WHERE key = ?", key);
  const kept = row?.data ? (JSON.parse(row.data) as LinkPreview) : null;
  if (row && Date.now() - row.fetched_at < (kept ? FRESH_MS : FRESH_EMPTY_MS)) return kept;
  let work = pending.get(key);
  if (!work) {
    limit(userId);
    work = slot(() => fetchPreview(url, country)).catch(() => null).then((fresh) => {
      const value = fresh ?? kept;
      run("INSERT OR REPLACE INTO link_previews (key, data, fetched_at) VALUES (?, ?, ?)", key, value && JSON.stringify(value), Date.now());
      return value;
    }).finally(() => pending.delete(key));
    pending.set(key, work);
  }
  return work;
}

export async function previewsOf(content: string, userId: string, country: string | null = null): Promise<LinkPreview[]> {
  const cards = await Promise.all(previewableLinks(content).map((url) => previewOf(url, userId, country)));
  return cards.filter((card): card is LinkPreview => !!card);
}

export async function readPreviewImage(id: string): Promise<Buffer> {
  if (!PREVIEW_IMAGE.test(id)) throw notFound("Imagem");
  try {
    return await readFile(join(directory, `${id}.webp`));
  } catch {
    throw notFound("Imagem");
  }
}

/** Cards nobody opened for a week go, and the pictures no card uses any more. */
export async function pruneLinkPreviews(): Promise<void> {
  run("DELETE FROM link_previews WHERE fetched_at < ?", Date.now() - KEEP_MS);
  const used = new Set(all<{ data: string }>("SELECT data FROM link_previews WHERE data IS NOT NULL").flatMap((row) => {
    const card = JSON.parse(row.data) as LinkPreview;
    return [card.image, card.icon, card.frame, card.background].flatMap((path) => /([a-f0-9]{32})\.webp$/.exec(path ?? "")?.[1] ?? []);
  }));
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (used.has(name.replace(/\.webp$/, ""))) continue;
    const file = join(directory, name);
    // A day of grace: an app may still show a card that was refreshed meanwhile.
    const info = await stat(file).catch(() => null);
    if (info && Date.now() - info.mtimeMs > FRESH_MS) await rm(file, { force: true });
  }
}

export function startLinkPreviews(): void {
  const prune = () => void pruneLinkPreviews().catch(() => undefined);
  prune();
  setInterval(prune, 6 * 3_600_000).unref();
}
