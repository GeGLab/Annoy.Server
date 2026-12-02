import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import sharp from "sharp";
import { countryOf, linkText, linkUrl, previewableLinks, readHead, readIco, readLinkPreview, resolveLink, type LinkFetch } from "@annoy/protocol";

const root = resolve(tmpdir()), directory = await mkdtemp(join(root, "annoy-previews-test-"));
process.env.ANNOY_ACCOUNT_MODE = "local";
process.env.ANNOY_DATA_DIR = directory;
const { db, run, one } = await import("../src/db.ts"), { channelRoutes } = await import("../src/routes/channels.ts"), { createSession } = await import("../src/auth.ts"), { HttpError } = await import("../src/errors.ts"), { Permission } = await import("@annoy/protocol");
const { previewOf, pruneLinkPreviews, setLinkFetch } = await import("../src/link-previews.ts"), { createLinkFetch } = await import("../src/link-fetch.ts");

const app = Fastify();
await app.register(multipart);
app.setErrorHandler((error, _request, reply) => reply.status(error instanceof HttpError ? error.status : 500).send({ message: (error as Error).message }));
channelRoutes(app);
const tokens: Record<string, string> = {};
for (const id of ["owner", "member", "outside"]) {
  run("INSERT INTO users(id,username,display_name,password_hash,created_at) VALUES(?,?,?,'!','2026-01-01')", id, id, id);
  tokens[id] = createSession(id);
}
run("INSERT INTO servers(id,name,owner_id,created_at) VALUES('server','Comunidade','owner','2026-01-01')");
for (const id of ["owner", "member"]) run("INSERT INTO members(server_id,user_id,joined_at) VALUES('server',?,'2026-01-01')", id);
run("INSERT INTO roles(id,server_id,name,permissions,position) VALUES('server','server','everyone',?,0)", Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES);
run("INSERT INTO channels(id,server_id,type,name,created_at) VALUES('general','server','text','geral','2026-01-01')");
// A message from before this feature existed.
run("INSERT INTO messages(id,channel_id,author_id,content,created_at) VALUES('old','general','owner','veja https://site.example/artigo.','2026-01-01')");
const auth = (id: string) => ({ authorization: `Bearer ${tokens[id]}` });
after(async () => {
  await app.close();
  db.close();
  if (dirname(directory) !== root || !basename(directory).startsWith("annoy-previews-test-")) throw new Error("Unsafe path");
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const photo = await sharp({ create: { width: 1200, height: 630, channels: 3, background: "#ffb020" } }).png().toBuffer();
const PAGE = `<!doctype html><html><head><title>Título velho</title><meta property="og:title" content="Artigo &amp; cia"><meta property='og:description' content='Um "resumo" > curto'>
<meta name=theme-color content=#0af><meta property="og:image" content="/capa.png"><link rel="icon" type="image/png" href="/icone.png"></head><body><meta property="og:title" content="falso"></body></html>`;
const requested: string[] = [];
const sites: Record<string, { type: string; body: string | Buffer; status?: number }> = {
  "https://site.example/artigo": { type: "text/html; charset=utf-8", body: PAGE },
  "https://site.example/capa.png": { type: "image/png", body: photo },
  "https://site.example/icone.png": { type: "image/png", body: photo },
  "https://site.example/foto.png": { type: "image/png", body: photo },
  "https://site.example/clipe.mp4": { type: "video/mp4", body: "…" },
};
const fake: LinkFetch = async (url, options) => {
  requested.push(url);
  const site = sites[url];
  if (!site) return null;
  const max = options.body(site.type);
  return { url, status: site.status ?? 200, type: site.type, body: new Uint8Array(Buffer.from(site.body)).subarray(0, Math.max(0, max)) };
};
setLinkFetch(fake);

/** A .ico with one 32-bit picture of one colour, the way most sites make them. */
function ico(size: number, [r, g, b]: [number, number, number]): Buffer {
  const header = Buffer.alloc(22 + 40);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
  header[6] = size; header[7] = size;
  header.writeUInt32LE(40 + size * size * 4, 14); header.writeUInt32LE(22, 18);
  header.writeUInt32LE(40, 22); header.writeInt32LE(size, 26); header.writeInt32LE(size * 2, 30); header.writeUInt16LE(1, 34); header.writeUInt16LE(32, 36);
  return Buffer.concat([header, Buffer.alloc(size * size * 4, Buffer.from([b, g, r, 255]))]);
}

test("a page without a cover gets its favicon.ico, and a small picture is marked as such", async () => {
  sites["https://plain.example/"] = { type: "text/html", body: "<title>Plain</title>" };
  sites["https://plain.example/favicon.ico"] = { type: "image/x-icon", body: ico(32, [10, 120, 250]) };
  sites["https://perfil.example/"] = { type: "text/html", body: '<title>Perfil</title><meta property="og:image" content="/eu.png">' };
  sites["https://perfil.example/eu.png"] = { type: "image/png", body: await sharp({ create: { width: 184, height: 184, channels: 3, background: "#303030" } }).png().toBuffer() };
  const plain = await previewOf("https://plain.example/", "member");
  assert.equal(plain?.image, null);
  const icon = await app.inject({ url: plain!.icon!.replace("/api", "") });
  const { data, info } = await sharp(icon.rawPayload).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 32);
  assert.ok(Math.abs(data[0]! - 10) < 12 && Math.abs(data[1]! - 120) < 12 && Math.abs(data[2]! - 250) < 12, [...data.subarray(0, 3)].join());
  const profile = await previewOf("https://perfil.example/", "member");
  assert.equal(profile?.small, true);
  assert.ok(profile?.image);
  // Broken files are no icon, never an error.
  for (const bad of [Buffer.alloc(0), Buffer.from([0, 0, 1, 0, 255, 255]), ico(32, [0, 0, 0]).subarray(0, 100)]) assert.equal(readIco(bad), null);
});

test("links: three different ones, outside code, without the app's own GIFs and stickers", () => {
  assert.deepEqual(previewableLinks("a https://a.example/x, https://a.example/x `https://code.example` ```\nhttps://block.example\n``` (https://b.example/y) https://c.example https://d.example"), ["https://a.example/x", "https://b.example/y", "https://c.example"]);
  assert.deepEqual(previewableLinks("||https://secret.example|| [site](https://a.example/x)"), ["https://a.example/x"]);
  assert.deepEqual(previewableLinks("https://giphy.com/gifs/abc123 https://cdn.example/i/" + "a".repeat(40) + ".webp"), []);
  for (const bad of ["http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://localhost/", "http://router.lan/", "http://[::1]/", "https://a.example:8443/", "https://user:pw@a.example/", "file:///etc/passwd", "http://intranet/"]) assert.equal(linkUrl(bad), null, bad);
});

test("reading a page: head only, entities, quotes, no disguised text and no slow input", () => {
  const head = readHead(PAGE);
  assert.equal(head.meta.get("og:title"), "Artigo & cia");
  assert.equal(head.meta.get("og:description"), 'Um "resumo" > curto');
  assert.equal(head.title, "Título velho");
  assert.equal(linkText("a\u202eb\u0000c\n d", 50), "a b c d");
  const started = Date.now();
  for (const hostile of ["<meta ".repeat(170_000), "<".repeat(1_000_000), "<meta a='".repeat(110_000), "<!--".repeat(250_000), "<title>".repeat(140_000), "<meta = = = ".repeat(80_000)]) readHead(hostile);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("the fetcher refuses private addresses, on every redirect, and connects to the address it checked", async () => {
  const dns: Record<string, string[]> = { "ok.example": ["93.184.216.34"], "inside.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "192.168.0.1"], "mapped.example": ["::ffff:127.0.0.1"], "meta.example": ["169.254.169.254"] };
  const sent: string[] = [];
  const get = createLinkFetch(async (host) => (dns[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })), undefined, async (url, address) => {
    sent.push(`${url.hostname}>${address.address}`);
    const to = url.searchParams.get("to");
    return { url: url.href, status: to ? 302 : 200, type: "text/html", body: new Uint8Array(), ...(to && { location: to }) };
  });
  const options = { accept: "*/*", body: () => 10 };
  assert.equal((await get("https://ok.example/", options))?.status, 200);
  for (const host of ["inside", "mixed", "mapped", "meta", "missing"]) assert.equal(await get(`https://${host}.example/`, options), null, host);
  for (const to of ["http://inside.example/", "http://127.0.0.1/", "file:///etc/passwd", "https://ok.example:22/"]) assert.equal(await get(`https://ok.example/?to=${encodeURIComponent(to)}`, options), null, to);
  assert.equal(await get(`https://ok.example/?to=${encodeURIComponent("?to=" + encodeURIComponent("?to=x"))}`, options).then((r) => r?.status), 200);
  assert.ok(sent.every((line) => line === "ok.example>93.184.216.34"), sent.join(" "));
});

test("a message's cards: old messages too, for who reads the channel, from one read of the site", async () => {
  const path = "/channels/general/messages/old/previews";
  assert.equal((await app.inject({ url: path })).statusCode, 401);
  assert.equal((await app.inject({ url: path, headers: auth("outside") })).statusCode, 404);
  requested.length = 0;
  const [first, second] = await Promise.all([app.inject({ url: path, headers: auth("member") }), app.inject({ url: path, headers: auth("owner") })]);
  const [card] = first.json();
  assert.deepEqual(first.json(), second.json());
  assert.equal(card.url, "https://site.example/artigo");
  assert.equal(card.title, "Artigo & cia");
  assert.equal(card.color, "#00aaff");
  assert.match(card.image, /^\/api\/link-previews\/[a-f0-9]{32}\.webp$/);
  assert.equal(requested.filter((url) => url === "https://site.example/artigo").length, 1);
  await app.inject({ url: path, headers: auth("member") });
  assert.equal(requested.length, 3);
  const image = await app.inject({ url: card.image.replace("/api", "") });
  assert.equal(image.statusCode, 200);
  const meta = await sharp(image.rawPayload).metadata();
  assert.equal(meta.format, "webp");
  assert.equal(meta.width, 960);
  assert.equal((await app.inject({ url: "/link-previews/..%2f..%2fannoy.webp" })).statusCode, 404);
});

test("sending without previews and removing them", async () => {
  const send = (user: string, payload: object) => app.inject({ method: "POST", url: "/channels/general/messages", headers: auth(user), payload });
  const off = (await send("member", { content: "https://site.example/artigo", previewsOff: true })).json();
  assert.equal(off.previewsOff, true);
  assert.deepEqual((await app.inject({ url: `/channels/general/messages/${off.id}/previews`, headers: auth("owner") })).json(), []);
  const mine = (await send("owner", { content: "https://site.example/foto.png" })).json();
  assert.equal(mine.previewsOff, undefined);
  assert.equal((await app.inject({ url: `/channels/general/messages/${mine.id}/previews`, headers: auth("member") })).json()[0].kind, "image");
  const remove = (user: string, id: string) => app.inject({ method: "DELETE", url: `/channels/general/messages/${id}/previews`, headers: auth(user) });
  assert.equal((await remove("member", mine.id)).statusCode, 403);
  assert.equal((await remove("owner", mine.id)).json().previewsOff, true);
  const theirs = (await send("member", { content: "https://site.example/clipe.mp4" })).json();
  assert.equal((await app.inject({ url: `/channels/general/messages/${theirs.id}/previews`, headers: auth("owner") })).json()[0].contentType, "video/mp4");
  // The owner manages messages.
  assert.equal((await remove("owner", theirs.id)).statusCode, 200);
});

test("the composer's preview needs permission to write, and a site that fails is remembered", async () => {
  const ask = (user: string, url: string) => app.inject({ method: "POST", url: "/channels/general/link-preview", headers: auth(user), payload: { url } });
  assert.equal((await ask("outside", "https://site.example/artigo")).statusCode, 404);
  assert.equal((await ask("member", "http://192.168.0.1/")).statusCode, 400);
  assert.equal((await ask("member", "https://site.example/artigo")).json().preview.title, "Artigo & cia");
  requested.length = 0;
  assert.equal((await ask("member", "https://fora.example/")).json().preview, null);
  await ask("member", "https://fora.example/");
  assert.equal(requested.length, 1);
});

test("known sites: YouTube, GitHub and Steam", async () => {
  const answers: Record<string, unknown> = {
    "https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ": { title: "Vídeo", author_name: "Canal" },
    "https://api.github.com/repos/o/r/pulls/7": { title: "Corrige", state: "closed", merged: true, user: { login: "ana" } },
    "https://store.steampowered.com/api/appdetails?appids=620&cc=BR": { 620: { success: true, data: { name: "Portal 2", short_description: "Um &amp; dois", header_image: "https://cdn.example/h.jpg", price_overview: { final_formatted: "R$ 10,99", discount_percent: 75 } } } },
  };
  const get: LinkFetch = async (url) => (url in answers ? { url, status: 200, type: "application/json", body: new TextEncoder().encode(JSON.stringify(answers[url])) } : url === "https://github.com/o/r/pull/7" ? { url, status: 200, type: "text/html", body: new TextEncoder().encode("<title>x</title>") } : null);
  const video = await resolveLink("https://youtu.be/dQw4w9WgXcQ?t=3", get);
  assert.equal(video?.preview.youtubeId, "dQw4w9WgXcQ");
  assert.equal(video?.preview.author, "Canal");
  assert.deepEqual((await resolveLink("https://github.com/o/r/pull/7", get))?.preview.facts, [{ type: "pull", value: "merged" }]);
  const game = await resolveLink("https://store.steampowered.com/app/620/Portal_2/", get, countryOf("pt-BR"));
  assert.equal(game?.preview.description, "Um & dois");
  assert.deepEqual(game?.preview.facts, [{ type: "price", value: "R$ 10,99", discount: 75 }]);
});

test("a card from another person's app can't name another link or video", () => {
  const url = "https://youtu.be/dQw4w9WgXcQ";
  assert.equal(readLinkPreview({ url: "https://evil.example", title: "x" }, [url]), null);
  const card = readLinkPreview({ url, kind: "youtube", youtubeId: "AAAAAAAAAAA", title: "x".repeat(999), color: "url(x)", facts: [{ type: "stars", value: -1 }, { type: "free" }], image: "https://evil.example/pixel.png" }, [url])!;
  assert.equal(card.youtubeId, "dQw4w9WgXcQ");
  assert.equal(card.image, null);
  assert.equal(card.color, null);
  assert.equal(card.title.length, 200);
  assert.deepEqual(card.facts, [{ type: "free" }]);
});

test("cards and pictures of a week ago are removed", async () => {
  run("UPDATE link_previews SET fetched_at = 1");
  const { utimes } = await import("node:fs/promises");
  const folder = join(directory, "link-previews");
  for (const name of await readdir(folder)) await utimes(join(folder, name), 1, 1);
  await pruneLinkPreviews();
  assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM link_previews")?.n, 0);
  assert.deepEqual(await readdir(folder), []);
});

test("a Steam profile: name, level, year, frame and background of the person, and only Steam's own pictures", async () => {
  const id = "76561197960265729", item = (n: string) => `items/10/${n.repeat(40)}.png`, cdn = "https://shared.fastly.steamstatic.com/community_assets/images/";
  const answers: Record<string, [string, string]> = {
    "https://steamcommunity.com/id/ana/?xml=1": ["text/xml", `<profile><steamID64>${id}</steamID64><steamID><![CDATA[Ana &amp; cia]]></steamID><avatarFull><![CDATA[https://avatars.example/a_full.jpg]]></avatarFull><memberSince>April 12, 2013</memberSince><summary><![CDATA[oi <b>gente</b>]]></summary><groups><group><avatarFull>https://grupo.example/g.jpg</avatarFull></group></groups></profile>`],
    [`https://api.steampowered.com/IPlayerService/GetProfileItemsEquipped/v1/?steamid=${id}`]: ["application/json", JSON.stringify({ response: { avatar_frame: { image_small: item("a") }, mini_profile_background: { image_large: "https://mau.example/x.png" }, animated_avatar: {} } })],
    "https://steamcommunity.com/miniprofile/1/json": ["application/json", '{"level":10}'],
  };
  const steam: LinkFetch = async (url, options) => { const a = answers[url]; return a ? { url, status: 200, type: a[0], body: options.body(a[0]) ? new TextEncoder().encode(a[1]) : new Uint8Array() } : null; };
  const found = await resolveLink("https://steamcommunity.com/id/ana/", steam);
  assert.deepEqual([found?.preview.title, found?.preview.site, found?.preview.description, found?.preview.profile], ["Ana & cia", "Steam", "oi gente", true]);
  assert.deepEqual(found?.preview.facts, [{ type: "level", value: 10 }, { type: "since", value: 2013 }]);
  assert.deepEqual([found?.imageUrl, found?.frameUrl, found?.backgroundUrl], ["https://avatars.example/a_full.jpg", cdn + item("a"), null]);
  assert.deepEqual(readLinkPreview(found!.preview, ["https://steamcommunity.com/id/ana/"])?.facts, found?.preview.facts);
});
