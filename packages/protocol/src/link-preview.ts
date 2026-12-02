// Link previews: which links of a message get a card and how a page becomes one. No network here:
// annoy-server (channels) and the desktop app (DMs) bring their own guarded `LinkFetch`.

export const LINK_PREVIEW_MAX = 3;

/** Small facts of known sites; the app writes their labels in the person's language. */
export type LinkFact =
  | { type: "stars"; value: number }
  | { type: "language"; value: string }
  | { type: "pull" | "issue"; value: "open" | "closed" | "merged" | "draft" }
  | { type: "price"; value: string; discount?: number }
  | { type: "free" }
  /** A Steam profile: its level, and the year the account was made. */
  | { type: "level" | "since"; value: number };

export interface LinkPreview {
  /** The link as written in the message; the card always opens and names this address. */
  url: string;
  kind: "page" | "youtube" | "image" | "video" | "audio";
  site: string;
  title: string;
  description: string;
  author: string;
  /** The site's theme colour, "#rrggbb". */
  color: string | null;
  facts: LinkFact[];
  /** Video ID, only for "youtube". */
  youtubeId?: string;
  /** Content type of a direct image, video or audio link. */
  contentType?: string;
  /** The picture is too small for a wide cover (a profile photo): it goes beside the text. */
  small?: true;
  /** A person's profile (Steam): their photo, with the frame and the background they chose there. */
  profile?: true;
  frame?: string | null;
  background?: string | null;
  /** Channels: path on the annoy-server. DMs carry the picture apart (social/link-previews.ts). */
  image: string | null;
  icon: string | null;
}

/** A page's picture narrower than this would be blurred as a cover. */
export const COVER_MIN_WIDTH = 400;

/** What the resolver found: the pictures are still addresses on the site. */
export interface ResolvedLink {
  preview: LinkPreview;
  imageUrl: string | null;
  iconUrl: string | null;
  frameUrl?: string | null;
  backgroundUrl?: string | null;
}

export interface LinkResponse {
  /** Final address, after redirects. */
  url: string;
  status: number;
  type: string;
  body: Uint8Array;
}
/**
 * One GET to a public address. `body` decides by content type whether the body is read at all, and
 * how many bytes of it at most; a longer body is cut there, never an error. Null: refused or failed.
 */
export type LinkFetch = (url: string, options: { accept: string; body: (type: string) => number }) => Promise<LinkResponse | null>;

const URL_TOKEN = /https?:\/\/[^\s<]+/g;
// Drawn by the app in their own way: GIFs and stickers.
const OWN_LINK = /^https:\/\/giphy\.com\/gifs\/[a-zA-Z0-9]{1,100}$|^https?:\/\/[^/\s?#@]+\/(?:i\/[a-f0-9]{40}\.(?:png|jpg|webp|gif)|api\/stickers\/[a-f0-9]{32}\.webp)$/;

/** The links of a message that get a card: the first three different ones, outside code and spoilers. */
export function previewableLinks(content: string): string[] {
  if (!content.includes("http")) return [];
  const text = content.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ").replace(/\|\|[\s\S]+?\|\|/g, " ");
  const found: string[] = [];
  for (const [token] of text.matchAll(URL_TOKEN)) {
    // Same trim the message text uses; markdown marks around a link are not part of it either.
    const raw = token.replace(/[),.;:!?*~]+$/, "");
    if (raw.length > 2048 || OWN_LINK.test(raw) || !linkUrl(raw) || found.includes(raw)) continue;
    found.push(raw);
    if (found.length === LINK_PREVIEW_MAX) break;
  }
  return found;
}

/** An address a preview may be fetched from (names are resolved and checked again by the fetcher). */
export function linkUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host) || /(^|\.)(localhost|local|internal|lan|home|arpa|test|invalid|onion)\.?$/.test(host)) return null;
  return url;
}

export function youtubeIdOf(raw: string): string | null {
  const url = linkUrl(raw);
  if (!url) return null;
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  const id = host === "youtu.be" ? url.pathname.slice(1)
    : host === "youtube.com" || host === "youtube-nocookie.com" ? url.searchParams.get("v") ?? /^\/(?:embed|shorts|live)\/([\w-]+)/.exec(url.pathname)?.[1] ?? null
    : null;
  return id && /^[\w-]{6,20}$/.test(id) ? id : null;
}

// Reading a page --------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", middot: "·", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
function decode(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (all, dec?: string, hex?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? all;
    const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
    return code > 31 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : " ";
  });
}
/** One clean line: no control or direction-changing characters (they could disguise the text). */
export function linkText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${[...clean].slice(0, max - 1).join("").trimEnd()}…`;
}

export interface PageHead { title: string; meta: Map<string, string>; links: { rel: string; href: string; type: string }[] }

/** The <head> of a page. One pass over the text, so a hostile page costs no more than its size. */
export function readHead(html: string): PageHead {
  const head: PageHead = { title: "", meta: new Map(), links: [] };
  let at = 0;
  while ((at = html.indexOf("<", at)) !== -1) {
    if (html.startsWith("<!--", at)) {
      const end = html.indexOf("-->", at + 4);
      if (end === -1) break;
      at = end + 3;
      continue;
    }
    const name = /^\/?[a-zA-Z]{1,12}/.exec(html.slice(at + 1, at + 14))?.[0].toLowerCase();
    if (!name) { at++; continue; }
    if (name === "/head" || name === "body") break;
    let i = at + 1 + name.length;
    const attrs = new Map<string, string>();
    while (i < html.length && html[i] !== ">") {
      if (/[\s/]/.test(html[i]!)) { i++; continue; }
      const start = i;
      while (i < html.length && !/[\s=>]/.test(html[i]!)) i++;
      const key = html.slice(start, Math.min(i, start + 40)).toLowerCase();
      while (i < html.length && /\s/.test(html[i]!)) i++;
      let value = "";
      if (html[i] === "=") {
        i++;
        while (i < html.length && /\s/.test(html[i]!)) i++;
        const quote = html[i];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, i + 1);
          if (end === -1) return head;
          value = html.slice(i + 1, end);
          i = end + 1;
        } else {
          const from = i;
          while (i < html.length && !/[\s>]/.test(html[i]!)) i++;
          value = html.slice(from, i);
        }
      }
      if (!attrs.has(key)) attrs.set(key, value.slice(0, 4096));
      if (i === start) i++;
    }
    at = i + 1;
    if (name === "meta") {
      const key = (attrs.get("property") ?? attrs.get("name") ?? attrs.get("itemprop"))?.toLowerCase();
      const content = attrs.get("content");
      if (key && content && !head.meta.has(key)) head.meta.set(key, decode(content));
    } else if (name === "link" && attrs.get("href") && head.links.length < 100) {
      head.links.push({ rel: (attrs.get("rel") ?? "").toLowerCase(), href: decode(attrs.get("href")!), type: (attrs.get("type") ?? "").toLowerCase() });
    } else if (name === "title" || name === "script" || name === "style" || name === "noscript") {
      // Case varies in old pages, but the closing tag is close; two exact spellings keep this linear.
      let end = html.indexOf(`</${name}`, at);
      if (end === -1) end = html.indexOf(`</${name.toUpperCase()}`, at);
      if (end === -1) break;
      if (name === "title" && !head.title) head.title = decode(html.slice(at, Math.min(end, at + 2000)));
      at = end;
    }
  }
  return head;
}

function decodeBody(body: Uint8Array, type: string): string {
  const label = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(new TextDecoder("latin1").decode(body.subarray(0, 2048)))?.[1] ?? "utf-8";
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

const absolute = (raw: string | undefined, base: string): string | null => {
  if (!raw) return null;
  try {
    return linkUrl(new URL(raw, base).href)?.href ?? null;
  } catch {
    return null;
  }
};
function color(raw: string | undefined): string | null {
  const value = raw?.trim().toLowerCase() ?? "";
  if (/^#[\da-f]{6}$/.test(value)) return value;
  return /^#[\da-f]{3}$/.test(value) ? `#${[...value.slice(1)].map((c) => c + c).join("")}` : null;
}
const hostOf = (url: URL) => url.hostname.replace(/^www\./, "");
const blank = (url: string, site: string): LinkPreview => ({ url, kind: "page", site, title: "", description: "", author: "", color: null, facts: [], image: null, icon: null });

// Known sites -----------------------------------------------------------------

async function json<T>(get: LinkFetch, url: string): Promise<T | null> {
  const res = await get(url, { accept: "application/json", body: (type) => (/json/i.test(type) ? 1024 * 1024 : 0) });
  if (!res || res.status !== 200) return null;
  try {
    return JSON.parse(new TextDecoder().decode(res.body)) as T;
  } catch {
    return null;
  }
}

async function youtube(raw: string, id: string, get: LinkFetch): Promise<ResolvedLink | null> {
  const watch = `https://www.youtube.com/watch?v=${id}`;
  const data = await json<{ title?: unknown; author_name?: unknown }>(get, `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`);
  if (!data) return null;
  return {
    preview: { ...blank(raw, "YouTube"), kind: "youtube", youtubeId: id, title: linkText(data.title, 200), author: linkText(data.author_name, 100), color: "#ff0033" },
    imageUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    iconUrl: "https://www.gstatic.com/youtube/img/branding/favicon/favicon_144x144.png",
  };
}

interface GithubRepo { full_name?: unknown; description?: unknown; stargazers_count?: unknown; language?: unknown; private?: unknown }
interface GithubIssue { title?: unknown; state?: unknown; merged?: unknown; draft?: unknown; user?: { login?: unknown } }
/** Facts from GitHub's public API, added to the page's own card; without an answer the card stays plain. */
async function githubFacts(url: URL, get: LinkFetch): Promise<Partial<LinkPreview> | null> {
  const [owner, repo, section, number, extra] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo || !/^[\w.-]{1,100}$/.test(owner) || !/^[\w.-]{1,100}$/.test(repo)) return null;
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  if (!section) {
    const data = await json<GithubRepo>(get, base);
    if (!data) return null;
    const facts: LinkFact[] = [];
    if (typeof data.stargazers_count === "number") facts.push({ type: "stars", value: data.stargazers_count });
    if (typeof data.language === "string") facts.push({ type: "language", value: linkText(data.language, 40) });
    return { title: linkText(data.full_name, 200), description: linkText(data.description, 400), facts };
  }
  if ((section !== "pull" && section !== "issues") || !number || !/^\d{1,9}$/.test(number) || extra) return null;
  const data = await json<GithubIssue>(get, `${base}/${section === "pull" ? "pulls" : "issues"}/${number}`);
  if (!data) return null;
  const value = data.merged === true ? "merged" : data.state === "closed" ? "closed" : data.draft === true ? "draft" : "open";
  return { title: `${linkText(data.title, 180)} #${number}`, description: `${owner}/${repo}`, author: linkText(data.user?.login, 60), facts: [{ type: section === "pull" ? "pull" : "issue", value }] };
}

async function steam(raw: string, appId: string, get: LinkFetch, country: string | null): Promise<ResolvedLink | null> {
  const answer = await json<Record<string, { success?: unknown; data?: { name?: unknown; short_description?: unknown; header_image?: unknown; is_free?: unknown; price_overview?: { final_formatted?: unknown; discount_percent?: unknown } } }>>(get, `https://store.steampowered.com/api/appdetails?appids=${appId}${country ? `&cc=${country}` : ""}`);
  const data = answer?.[appId]?.success === true ? answer[appId].data : null;
  if (!data) return null;
  const price = linkText(data.price_overview?.final_formatted, 30);
  const discount = data.price_overview?.discount_percent;
  const facts: LinkFact[] = data.is_free === true ? [{ type: "free" }] : price ? [{ type: "price", value: price, ...(typeof discount === "number" && discount > 0 && discount <= 100 && { discount: Math.round(discount) }) }] : [];
  return {
    preview: { ...blank(raw, "Steam"), title: linkText(data.name, 200), description: linkText(decode(String(data.short_description ?? "")), 400), color: "#1b2838", facts },
    imageUrl: absolute(typeof data.header_image === "string" ? data.header_image : undefined, raw),
    iconUrl: "https://store.steampowered.com/favicon.ico",
  };
}

interface SteamItem { image_small?: unknown; image_large?: unknown }
/** A public Steam profile, without a key: the profile's XML, its equipped items and its mini profile. */
async function steamProfile(raw: string, url: URL, get: LinkFetch): Promise<ResolvedLink | null> {
  const path = /^\/(id\/[\w-]{1,64}|profiles\/\d{17})\/?$/.exec(url.pathname)?.[1];
  if (!path) return null;
  const answer = await get(`https://steamcommunity.com/${path}/?xml=1`, { accept: "text/xml", body: (type) => (/xml/i.test(type) ? 256 * 1024 : 0) });
  if (!answer || answer.status !== 200) return null;
  const xml = new TextDecoder().decode(answer.body);
  // The first of each is the person's own; their groups come after.
  const field = (name: string) => {
    const from = xml.indexOf(`<${name}>`), to = from < 0 ? -1 : xml.indexOf(`</${name}>`, from);
    return to < 0 ? "" : xml.slice(from + name.length + 2, to).replace(/^\s*<!\[CDATA\[/, "").replace(/\]\]>\s*$/, "");
  };
  const id = /^\d{17}$/.exec(field("steamID64"))?.[0];
  const name = linkText(decode(field("steamID")), 200);
  if (!id || !name) return null;
  const [equipped, mini] = await Promise.all([
    json<{ response?: { mini_profile_background?: SteamItem; avatar_frame?: SteamItem; animated_avatar?: SteamItem } }>(get, `https://api.steampowered.com/IPlayerService/GetProfileItemsEquipped/v1/?steamid=${id}`),
    json<{ level?: unknown }>(get, `https://steamcommunity.com/miniprofile/${BigInt(id) - 76561197960265728n}/json`),
  ]);
  const item = (value: unknown) => (typeof value === "string" && /^items\/\d{1,10}\/[a-f0-9]{40}\.(?:png|jpg|gif)$/.test(value) ? `https://shared.fastly.steamstatic.com/community_assets/images/${value}` : null);
  const items = equipped?.response;
  const summary = linkText(decode(field("summary").slice(0, 4000).replace(/<[^<>]{0,500}>/g, " ")), 400);
  const since = /\b(20\d\d)\b/.exec(field("memberSince"))?.[1];
  const facts: LinkFact[] = [];
  if (typeof mini?.level === "number" && Number.isSafeInteger(mini.level) && mini.level > 0) facts.push({ type: "level", value: mini.level });
  if (since) facts.push({ type: "since", value: Number(since) });
  return {
    preview: { ...blank(raw, "Steam"), title: name, description: summary === "No information given." ? "" : summary, facts, profile: true },
    imageUrl: item(items?.animated_avatar?.image_small) ?? absolute(field("avatarFull"), url.href),
    iconUrl: "https://store.steampowered.com/favicon.ico",
    frameUrl: item(items?.avatar_frame?.image_small),
    backgroundUrl: item(items?.mini_profile_background?.image_large),
  };
}

// The resolver ----------------------------------------------------------------

const HTML_MAX = 1024 * 1024;

/** "BR" from "pt-BR": whose prices a shop's card shows. Null for anything else. */
export const countryOf = (region: unknown): string | null => (typeof region === "string" ? /^(?:[a-z]{2,3}-(?:[A-Z][a-z]{3}-)?)?([A-Z]{2})$/.exec(region)?.[1] ?? null : null);
const steamApp = (url: URL) => (hostOf(url) === "store.steampowered.com" ? /^\/app\/(\d{1,10})(?:\/|$)/.exec(url.pathname)?.[1] : undefined);
/** Whether the card differs by country (a price), so each country's is kept apart. */
export function previewVaries(raw: string): boolean {
  const url = linkUrl(raw);
  return !!url && !!steamApp(url);
}

/** The card of a link, or null when the site gives nothing to show. */
export async function resolveLink(raw: string, get: LinkFetch, country: string | null = null): Promise<ResolvedLink | null> {
  const url = linkUrl(raw);
  if (!url) return null;
  const host = hostOf(url);
  const video = youtubeIdOf(raw);
  if (video) {
    const card = await youtube(raw, video, get);
    if (card) return card;
  }
  const app = steamApp(url);
  if (app) {
    const card = await steam(raw, app, get, country);
    if (card) return card;
  }
  if (host === "steamcommunity.com") {
    const card = await steamProfile(raw, url, get);
    if (card) return card;
  }
  const github = host === "github.com" ? githubFacts(url, get) : Promise.resolve(null);
  const [page, facts] = await Promise.all([get(url.href, { accept: "text/html,application/xhtml+xml,image/*,video/*,audio/*;q=0.8", body: (type) => (/^(text\/html|application\/xhtml\+xml)\b/i.test(type) ? HTML_MAX : 0) }), github]);
  if (!page || page.status < 200 || page.status >= 300) return null;
  const type = page.type.split(";")[0]!.trim().toLowerCase();
  const media = /^(image|video|audio)\/[\w.+-]+$/.exec(type)?.[1] as "image" | "video" | "audio" | undefined;
  if (media) {
    if (media === "image" && !/^image\/(png|jpe?g|gif|webp|avif)$/.test(type)) return null;
    let file = "";
    try { file = decodeURIComponent(url.pathname.split("/").pop() ?? ""); } catch { /* the host names it */ }
    return { preview: { ...blank(raw, host), kind: media, contentType: type, title: linkText(file, 200) || host }, imageUrl: media === "image" ? url.href : null, iconUrl: null };
  }
  if (type !== "text/html" && type !== "application/xhtml+xml") return null;
  const head = readHead(decodeBody(page.body, page.type));
  const meta = (...keys: string[]) => { for (const key of keys) { const value = head.meta.get(key)?.trim(); if (value) return value; } return undefined; };
  const preview: LinkPreview = {
    ...blank(raw, linkText(meta("og:site_name", "application-name"), 60) || host),
    title: linkText(meta("og:title", "twitter:title") ?? head.title, 200),
    description: linkText(meta("og:description", "twitter:description", "description"), 400),
    author: linkText(meta("author"), 100),
    color: color(meta("theme-color")),
    ...facts,
  };
  const imageUrl = absolute(meta("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"), page.url);
  if (!preview.title && !imageUrl) return null;
  preview.title ||= host;
  // Raster icons only, the largest kinds first; a site that names none may still have the usual file.
  const icons = head.links.filter((l) => /(^|\s)(icon|apple-touch-icon)(\s|$)/.test(l.rel) && !/svg/.test(l.type) && !/\.svg(\?|$)/i.test(l.href));
  const icon = icons.find((l) => l.rel.includes("apple")) ?? icons.find((l) => !/\.ico(\?|$)/i.test(l.href)) ?? icons[0];
  // GitHub's usual icon is black on nothing: it disappears on a dark card.
  return { preview, imageUrl, iconUrl: host === "github.com" ? "https://github.com/fluidicon.png" : absolute(icon?.href ?? "/favicon.ico", page.url) };
}

/** A preview that came from another person (inside a DM): only well-formed, bounded values pass. */
export function readLinkPreview(value: unknown, allowed: readonly string[]): LinkPreview | null {
  const r = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  if (!r || typeof r.url !== "string" || !allowed.includes(r.url)) return null;
  const kind = r.kind === "youtube" || r.kind === "image" || r.kind === "video" || r.kind === "audio" ? r.kind : "page";
  // The video is the one of the link itself, whatever the sender's app says.
  const id = kind === "youtube" ? youtubeIdOf(r.url) : null;
  if (kind === "youtube" && !id) return null;
  const facts: LinkFact[] = [];
  for (const raw of Array.isArray(r.facts) ? r.facts.slice(0, 4) : []) {
    const f = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    if (f.type === "stars" && typeof f.value === "number" && Number.isSafeInteger(f.value) && f.value >= 0) facts.push({ type: "stars", value: f.value });
    else if (f.type === "language" && linkText(f.value, 40)) facts.push({ type: "language", value: linkText(f.value, 40) });
    else if ((f.type === "pull" || f.type === "issue") && (f.value === "open" || f.value === "closed" || f.value === "merged" || f.value === "draft")) facts.push({ type: f.type, value: f.value });
    else if (f.type === "price" && linkText(f.value, 30)) facts.push({ type: "price", value: linkText(f.value, 30), ...(typeof f.discount === "number" && f.discount > 0 && f.discount <= 100 && { discount: Math.round(f.discount) }) });
    else if (f.type === "free") facts.push({ type: "free" });
    else if ((f.type === "level" || f.type === "since") && typeof f.value === "number" && Number.isSafeInteger(f.value) && f.value >= 0) facts.push({ type: f.type, value: f.value });
  }
  return {
    url: r.url, kind, site: linkText(r.site, 60), title: linkText(r.title, 200), description: linkText(r.description, 400), author: linkText(r.author, 100),
    color: color(typeof r.color === "string" ? r.color : undefined), facts,
    ...(id && { youtubeId: id }),
    ...(kind === "page" && r.small === true && { small: true as const }),
    ...(kind === "page" && r.profile === true && { profile: true as const }),
    ...(kind !== "page" && kind !== "youtube" && { contentType: typeof r.contentType === "string" && new RegExp(`^${kind}/[\\w.+-]{1,60}$`).test(r.contentType) ? r.contentType : `${kind}/*` }),
    image: null, icon: null,
  };
}

/**
 * The largest picture of a .ico file: a PNG as it is, or 32-bit pixels. Older palettes are left out (null).
 * Only for the server: browsers decode .ico themselves.
 */
export function readIco(file: Uint8Array): { png: Uint8Array } | { width: number; height: number; rgba: Uint8Array } | null {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file.length < 6 || view.getUint16(0, true) !== 0 || view.getUint16(2, true) !== 1) return null;
  const entries = Array.from({ length: Math.min(view.getUint16(4, true), 32) }, (_, i) => 6 + i * 16)
    .filter((at) => at + 16 <= file.length)
    .map((at) => ({ width: file[at] || 256, size: view.getUint32(at + 8, true), offset: view.getUint32(at + 12, true) }))
    .filter((e) => e.size > 40 && e.offset + e.size <= file.length)
    .sort((a, b) => b.width - a.width);
  for (const { size, offset } of entries) {
    if (view.getUint32(offset) === 0x89504e47) return { png: file.subarray(offset, offset + size) };
    const width = view.getInt32(offset + 4, true), height = view.getInt32(offset + 8, true) / 2;
    const pixels = offset + view.getUint32(offset, true);
    if (view.getUint16(offset + 14, true) !== 32 || width < 1 || width > 256 || height < 1 || height > 256 || !Number.isInteger(height) || pixels + width * height * 4 > offset + size) continue;
    const rgba = new Uint8Array(width * height * 4);
    // Rows go from the bottom up, as blue, green, red, alpha.
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const from = pixels + ((height - 1 - y) * width + x) * 4, to = (y * width + x) * 4;
      rgba[to] = file[from + 2]!; rgba[to + 1] = file[from + 1]!; rgba[to + 2] = file[from]!; rgba[to + 3] = file[from + 3]!;
    }
    return { width, height, rgba };
  }
  return null;
}
