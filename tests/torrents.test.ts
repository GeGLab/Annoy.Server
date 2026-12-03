import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttp } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

const directory = await mkdtemp(join(tmpdir(), "annoy-torrents-"));
process.env.ANNOY_ACCOUNT_MODE = "local";
process.env.ANNOY_DATA_DIR = directory;

// SOCKS5 on this machine: every test goes through it, so a direct connection would be missed by `proxied`.
let proxyUp = true;
const proxied: string[] = [];
const proxy = createServer((socket) => {
  if (!proxyUp) return void socket.destroy();
  let step = 0;
  socket.on("error", () => undefined);
  const onData = (data: Buffer) => {
    if (step === 0) { step = 1; socket.write(Buffer.from([5, 2])); }
    else if (step === 1) { assert.equal(data.toString("latin1", 2, 2 + data[1]!), "user"); assert.equal(data.subarray(3 + data[1]!).toString(), "p@ss"); step = 2; socket.write(Buffer.from([1, 0])); }
    else if (step === 2) {
      step = 3;
      const address = data.subarray(4, 8).join("."), port = data.readUInt16BE(8);
      if (data[1] === 1) {
        proxied.push(`tcp ${port}`);
        socket.off("data", onData);
        const out = connect(port, address, () => { socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); socket.pipe(out); out.pipe(socket); });
        out.on("error", () => socket.destroy());
        socket.on("close", () => out.destroy());
        out.on("close", () => socket.destroy());
      } else {
        const relay = createSocket("udp4");
        let client = 0;
        relay.on("message", (m, from) => {
          if (m[0] === 0 && m[1] === 0 && m[2] === 0 && m[3] === 1 && (!client || from.port === client)) {
            client = from.port;
            proxied.push(`udp ${m.readUInt16BE(8)}`);
            relay.send(m.subarray(10), m.readUInt16BE(8), m.subarray(4, 8).join("."));
          } else {
            const head = Buffer.from([0, 0, 0, 1, 127, 0, 0, 1, 0, 0]);
            head.writeUInt16BE(from.port, 8);
            relay.send(Buffer.concat([head, m]), client, "127.0.0.1");
          }
        });
        relay.bind(0, "127.0.0.1", () => {
          const reply = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
          reply.writeUInt16BE(relay.address().port, 8);
          socket.write(reply);
        });
        socket.on("close", () => relay.close());
      }
    }
  };
  socket.on("data", onData);
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
process.env.ANNOY_TORRENT_PROXY = `socks5://user:p%40ss@127.0.0.1:${(proxy.address() as AddressInfo).port}`;

// A 0.13 database: @everyone without the torrent permissions, and a role that must not get them.
{
  const old = new DatabaseSync(join(directory, "annoy.db"));
  old.exec("CREATE TABLE roles (id TEXT PRIMARY KEY, server_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT, permissions INTEGER NOT NULL, position INTEGER NOT NULL DEFAULT 0)");
  old.exec("INSERT INTO roles VALUES ('s','s','@everyone',NULL,3,0),('r','s','role',NULL,0,1)");
  old.close();
}

const { db, run, one } = await import("../src/db.ts");
const { createSession } = await import("../src/auth.ts");
const { serverRoutes } = await import("../src/routes/servers.ts");
const { channelRoutes } = await import("../src/routes/channels.ts");
const { torrentRoutes, refreshDue } = await import("../src/torrents.ts");
const { allowAddresses, route } = await import("../src/torrents/route.ts");
const { setBootstrap } = await import("../src/torrents/metadata.ts");
const { decode, encode, isDict, buf } = await import("../src/torrents/bencode.ts");
const { buildMagnet, hasPasskey, parseInfo, parseMagnet, parseTorrentFile } = await import("../src/torrents/metainfo.ts");
const { HttpError } = await import("../src/errors.ts");
const { Permission } = await import("@annoy/protocol");
setBootstrap([]);
allowAddresses((address) => address === "127.0.0.1");

const app = Fastify();
await app.register((await import("@fastify/multipart")).default);
app.setErrorHandler((e, _req, reply) => reply.status(e instanceof HttpError ? e.status : ((e as { statusCode?: number }).statusCode ?? 500)).send({ error: (e as { code?: string }).code, message: (e as Error).message }));
serverRoutes(app);
channelRoutes(app);
torrentRoutes(app);
const tokens: Record<string, string> = {};
for (const id of ["owner", "manager", "member", "admin"]) {
  run("INSERT INTO users(id,username,display_name,password_hash,created_at) VALUES(?,?,?,'!','2026-01-01')", id, id, id);
  tokens[id] = createSession(id);
}
run("INSERT INTO servers(id,name,owner_id,created_at) VALUES('s','s','owner','2026-01-01')");
run("INSERT INTO roles(id,server_id,name,permissions,position) VALUES('m','s','manager',?,2),('a','s','admin',?,3)", Permission.MANAGE_CHANNELS | Permission.MANAGE_ROLES | Permission.MANAGE_MESSAGES, Permission.ADMINISTRATOR);
for (const id of Object.keys(tokens)) run("INSERT INTO members(server_id,user_id,joined_at) VALUES('s',?,'2026-01-01')", id);
run("INSERT INTO member_roles(server_id,user_id,role_id) VALUES('s','manager','m'),('s','admin','a')");
const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, user = "owner", payload?: object) => app.inject({ method, url, headers: { authorization: `Bearer ${tokens[user]}` }, ...(payload && { payload }) });
const room = async (name: string, torrentNetwork?: string, user = "owner") => {
  const res = await call("POST", "/servers/s/channels", user, { name, type: "torrent", ...(torrentNetwork && { torrentNetwork }) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as { id: string; torrentNetwork: string; createdBy: string };
};
const upload = (id: string, file: Buffer, fields: Record<string, string> = {}, user = "owner") => {
  const b = "----annoy";
  const payload = Buffer.concat([
    ...Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="x.torrent"\r\nContent-Type: application/x-bittorrent\r\n\r\n`), file, Buffer.from(`\r\n--${b}--\r\n`),
  ]);
  return app.inject({ method: "POST", url: `/channels/${id}/torrents`, headers: { authorization: `Bearer ${tokens[user]}`, "content-type": `multipart/form-data; boundary=${b}` }, payload });
};
const until = async <T>(read: () => Promise<T | null | undefined | false>): Promise<T> => {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out");
};

const info = (name: string, extra: object = {}) => encode({ name, "piece length": 16384, pieces: Buffer.alloc(40, 7), files: [{ length: 20000, path: ["docs", "lê.txt"] }, { length: 12768, path: [".pad", "1"], attr: "p" }, { length: 5, path: ["b\u202e.bin"] }], ...extra });
const wrap = (raw: Buffer, trackers: string[], extra: object = {}) => Buffer.concat([Buffer.from("d"), ...(trackers[0] ? [encode("announce"), encode(trackers[0]), encode("announce-list"), encode(trackers.map((t) => [t]))] : []), ...Object.entries(extra).flatMap(([k, v]) => [encode(k), encode(v as never)]), encode("info"), raw, Buffer.from("e")]);
const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

// Trackers and a peer -----------------------------------------------------------
let seeders = 12;
const actions: number[] = [];
let peerPort = 0;
const udp = createSocket("udp4");
udp.on("message", (m, from) => {
  const first = m.subarray(0, 8).toString("hex") === "0000041727101980";
  const action = m.readUInt32BE(8);
  actions.push(action);
  const head = Buffer.concat([m.subarray(8, 12), m.subarray(12, 16)]);
  if (first) return udp.send(Buffer.concat([head, Buffer.from("0102030405060708", "hex")]), from.port, from.address);
  if (action === 2) {
    const n = (m.length - 16) / 20;
    const body = Buffer.alloc(12 * n);
    for (let i = 0; i < n; i++) { body.writeUInt32BE(seeders, i * 12); body.writeUInt32BE(99, i * 12 + 4); body.writeUInt32BE(3, i * 12 + 8); }
    return udp.send(Buffer.concat([head, body]), from.port, from.address);
  }
  const peer = Buffer.from([127, 0, 0, 1, 0, 0]);
  peer.writeUInt16BE(peerPort, 4);
  udp.send(Buffer.concat([head, Buffer.alloc(12), peer]), from.port, from.address);
});
udp.bind(0, "127.0.0.1");
await once(udp, "listening");
const udpTracker = `udp://127.0.0.1:${udp.address().port}/announce`;
const http = createHttp((req, res) => {
  const hash = /info_hash=((?:%[0-9a-f]{2})+)/.exec(req.url!)![1]!;
  assert.ok(req.url!.startsWith("/x/scrape?"), req.url);
  const key = Buffer.from(hash.replaceAll("%", ""), "hex");
  res.end(Buffer.concat([Buffer.from("d5:filesd"), encode(key), encode({ complete: 40, incomplete: 1, downloaded: 5 }), Buffer.from("ee")]));
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const httpTracker = `http://127.0.0.1:${(http.address() as AddressInfo).port}/x/announce`;

const served = info("from peers", { blob: Buffer.alloc(40_000, 1) });
const asked: string[] = [];
const peer = createServer((socket: Socket) => {
  let pending = Buffer.alloc(0);
  let greeted = false;
  const send = (id: number, body: Buffer) => { const h = Buffer.alloc(6); h.writeUInt32BE(body.length + 2); h[4] = 20; h[5] = id; socket.write(Buffer.concat([h, body])); };
  socket.on("error", () => undefined);
  socket.on("data", (d) => {
    pending = Buffer.concat([pending, d]);
    if (!greeted) {
      if (pending.length < 68) return;
      greeted = true;
      socket.write(pending.subarray(0, 68));
      send(0, encode({ m: { ut_metadata: 3 }, metadata_size: served.length }));
      pending = pending.subarray(68);
    }
    while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE()) {
      const m = pending.subarray(4, 4 + pending.readUInt32BE());
      pending = pending.subarray(4 + m.length);
      asked.push(`${m[0]}`);
      if (m[1] !== 3) continue;
      const piece = (decode(m.subarray(2)).value as Map<string, number>).get("piece")!;
      send(1, Buffer.concat([encode({ msg_type: 1, piece, total_size: served.length }), served.subarray(piece * 16384, (piece + 1) * 16384)]));
    }
  });
});
peer.listen(0, "127.0.0.1");
await once(peer, "listening");
peerPort = (peer.address() as AddressInfo).port;

after(async () => {
  await app.close();
  udp.close();
  http.close();
  peer.close();
  proxy.close();
  db.close();
  await rm(directory, { recursive: true, force: true });
});

test("existing servers: only @everyone gets the torrent permissions", () => {
  const perms = (id: string) => one<{ permissions: number }>("SELECT permissions FROM roles WHERE id = ?", id)!.permissions;
  assert.equal(perms("s"), 3 | Permission.VIEW_TORRENTS | Permission.ADD_TORRENTS);
  assert.equal(perms("r"), 0);
});

test("torrent files, magnets and passkeys are read; broken input is refused", () => {
  const raw = info("Coisa");
  const t = parseTorrentFile(wrap(raw, ["udp://a.example:1/announce", "javascript:alert(1)", "http://b.example/announce"], { "created by": "mk", "creation date": 1_700_000_000 }));
  assert.equal(t.infoHash, sha1(raw));
  assert.deepEqual(t.files, [{ path: "docs/lê.txt", size: 20000 }, { path: "b.bin", size: 5 }]);
  assert.equal(t.size, 20005);
  assert.equal(t.pieceCount, 2);
  assert.deepEqual(t.trackers, ["udp://a.example:1/announce", "http://b.example/announce"]);
  assert.equal(t.createdAt, "2023-11-14T22:13:20.000Z");
  const v2 = parseInfo(encode({ name: "v2", "piece length": 16384, "meta version": 2, "file tree": { dir: { "a.txt": { "": { length: 20000 } } } } }));
  assert.equal(v2.infoHash, null);
  assert.equal(v2.infoHashV2?.length, 64);
  assert.deepEqual(v2.files, [{ path: "dir/a.txt", size: 20000 }]);
  for (const bad of ["", "d", "i1e", "d4:infoi1ee", "d4:infod4:name1:a12:piece lengthi-1e6:pieces0:ee", "d4:info99999999999:a", "l".repeat(5000)]) assert.throws(() => parseTorrentFile(Buffer.from(bad)), bad.slice(0, 20));
  const magnet = buildMagnet({ ...t, name: "A & B" });
  assert.deepEqual(parseMagnet(magnet), { infoHash: t.infoHash, infoHashV2: null, name: "A & B", size: 20005, trackers: t.trackers });
  assert.equal(parseMagnet("magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")?.infoHash, "0".repeat(40));
  assert.equal(parseMagnet("magnet:?dn=x"), null);
  assert.equal(parseMagnet("https://x.example"), null);
  for (const key of ["https://t.example/0123456789abcdef0123456789abcdef/announce", "https://t.example/announce.php?passkey=x", "https://t.example/a/announce?x=0a1b2c3d4e5f60718293"]) assert.ok(hasPasskey(key), key);
  for (const open of ["udp://tracker.opentrackr.org:1337/announce", "http://tracker.example/announce", "https://tracker.example:443/announce.php"]) assert.ok(!hasPasskey(open), open);
});

test("a .torrent shows its metadata, and the best count of its trackers, through the proxy", async () => {
  const { id } = await room("geral");
  const raw = info("Pacote");
  const file = wrap(raw, [udpTracker, httpTracker]);
  const res = await upload(id, file, { description: "oi" }, "member");
  assert.equal(res.statusCode, 200, res.body);
  const list = () => call("GET", `/channels/${id}/torrents`, "member").then((r) => r.json());
  const t = await until(async () => { const x = (await list()).torrents[0]; return x.seeders !== null && x; });
  assert.deepEqual([t.name, t.size, t.fileCount, t.infoHash, t.seeders, t.leechers, t.metadata, t.hasFile, t.description], ["Pacote", 20005, 2, sha1(raw), 40, 3, "ready", true, "oi"]);
  assert.ok(proxied.some((p) => p === `udp ${udp.address().port}`) && proxied.some((p) => p === `tcp ${(http.address() as AddressInfo).port}`));
  assert.ok(!actions.includes(1), "asking for counts never announces");
  assert.equal((await call("GET", `/channels/${id}/torrents/${t.id}/files`)).json().total, 2);
  assert.ok((await call("GET", `/channels/${id}/torrents/${t.id}/file`)).rawPayload.equals(file));
  const twin = await call("POST", `/channels/${id}/torrents`, "owner", { magnet: `magnet:?xt=urn:btih:${sha1(raw)}` });
  assert.deepEqual([twin.statusCode, twin.json().message], [409, "Este torrent já está na sala."]);

  // Nothing is asked again before 30 minutes, and then the counts change.
  seeders = 70;
  await refreshDue();
  assert.equal((await list()).torrents[0].seeders, 40);
  run("UPDATE torrents SET scraped_at = scraped_at - 1800001");
  await refreshDue();
  assert.equal((await list()).torrents[0].seeders, 70);

  // A proxy that is down means no answer, never another way out.
  proxyUp = false;
  seeders = 1;
  const before = actions.length;
  run("UPDATE torrents SET scraped_at = 0");
  await refreshDue();
  assert.equal(actions.length, before);
  assert.equal((await list()).torrents[0].seeders, 70);
  proxyUp = true;

  assert.equal((await call("DELETE", `/channels/${id}/torrents/${t.id}`, "manager")).statusCode, 403, "managing messages is not enough");
  assert.equal((await call("DELETE", `/channels/${id}/torrents/${t.id}`, "admin")).statusCode, 200);
  const own = (await upload(id, wrap(info("Meu"), []), {}, "member")).json();
  assert.equal((await call("DELETE", `/channels/${id}/torrents/${own.id}`, "member")).statusCode, 200);
  assert.equal(one<{ n: number }>("SELECT COUNT(*) n FROM torrent_data")!.n, 0);
});

test("a pasted magnet gets its files from peers only in full rooms, and never asks for content", async () => {
  const magnet = `magnet:?xt=urn:btih:${sha1(served)}&dn=link&tr=${encodeURIComponent(udpTracker)}`;
  for (const network of ["off", "trackers"]) {
    const { id } = await room(network, network);
    actions.length = 0;
    const t = (await call("POST", `/channels/${id}/torrents`, "member", { magnet })).json();
    assert.deepEqual([t.name, t.metadata, t.size, t.hasFile], ["link", "missing", null, false]);
    if (network === "trackers") await until(async () => (await call("GET", `/channels/${id}/torrents`)).json().torrents[0].seeders !== null);
    else await new Promise((r) => setTimeout(r, 200));
    assert.ok(!actions.includes(1));
    if (network === "off") assert.equal(actions.length, 0);
  }
  const { id, torrentNetwork } = await room("completo");
  assert.equal(torrentNetwork, "full");
  assert.equal((await call("POST", `/channels/${id}/torrents`, "member", { magnet })).json().metadata, "pending");
  const t = await until(async () => { const x = (await call("GET", `/channels/${id}/torrents`)).json().torrents[0]; return x.metadata === "ready" && x; });
  assert.deepEqual([t.name, t.fileCount, t.size, t.hasFile], ["from peers", 2, 20005, true]);
  assert.deepEqual([...new Set(asked)], ["20"], "only extension messages reach the peer");
  const built = (await call("GET", `/channels/${id}/torrents/${t.id}/file`)).rawPayload;
  assert.equal(parseTorrentFile(built).infoHash, sha1(served));
});

test("private trackers need the second confirmation and their passkey is never announced", async () => {
  const { id } = await room("privados");
  const priv = wrap(info("Privado", { private: 1 }), [httpTracker]);
  const first = await upload(id, priv);
  assert.deepEqual([first.statusCode, first.json().error], [409, "torrent_private"]);
  assert.equal((await call("GET", `/channels/${id}/torrents`)).json().total, 0);
  assert.equal((await upload(id, priv, { confirmPrivate: "true" })).json().private, true);
  const magnet = `magnet:?xt=urn:btih:${"ab".repeat(20)}&tr=${encodeURIComponent(`${udpTracker}?passkey=1`)}`;
  assert.equal((await call("POST", `/channels/${id}/torrents`, "owner", { magnet })).json().error, "torrent_private");
  actions.length = 0;
  assert.equal((await call("POST", `/channels/${id}/torrents`, "owner", { magnet, confirmPrivate: true })).json().metadata, "missing");
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!actions.includes(1));
});

test("seeing and adding are separate permissions; without seeing, the room does not exist", async () => {
  const { id } = await room("permissões");
  const deny = (bits: number) => call("PUT", `/channels/${id}/overwrites/s`, "owner", { targetType: "role", allow: 0, deny: bits });
  const magnet = `magnet:?xt=urn:btih:${"cd".repeat(20)}`;
  await deny(Permission.ADD_TORRENTS);
  assert.equal((await call("POST", `/channels/${id}/torrents`, "member", { magnet })).statusCode, 403);
  assert.equal((await call("GET", `/channels/${id}/torrents`, "member")).statusCode, 200);
  await deny(Permission.VIEW_TORRENTS);
  assert.equal((await call("GET", `/channels/${id}/torrents`, "member")).statusCode, 404);
  assert.ok(!(await call("GET", "/servers/s", "member")).json().channels.some((c: { id: string }) => c.id === id));
  assert.ok((await call("GET", "/servers/s", "admin")).json().channels.some((c: { id: string }) => c.id === id));
});

test("only who created the room and the server owner change its network", async () => {
  const { id, createdBy } = await room("rede", "trackers", "manager");
  assert.equal(createdBy, "manager");
  assert.equal((await call("PATCH", `/channels/${id}`, "admin", { torrentNetwork: "full" })).statusCode, 403);
  assert.equal((await call("PATCH", `/channels/${id}`, "admin", { torrentNetwork: "trackers", topic: "x" })).statusCode, 200, "sending the same value is not a change");
  assert.equal((await call("PATCH", `/channels/${id}`, "manager", { torrentNetwork: "off" })).json().torrentNetwork, "off");
  assert.equal((await call("PATCH", `/channels/${id}`, "owner", { torrentNetwork: "full" })).json().torrentNetwork, "full");
});

test("addresses inside the network are refused", async () => {
  allowAddresses((await import("../src/public-https.ts")).isPublicAddress);
  const before = proxied.length;
  for (const [address, port] of [["127.0.0.1", 80], ["192.168.0.1", 80], ["169.254.169.254", 80], ["::1", 80], ["1.1.1.1", 25]] as const) await assert.rejects(route().tcp(address, port, AbortSignal.timeout(1000)), /refused/);
  assert.equal(proxied.length, before);
  allowAddresses((address) => address === "127.0.0.1");
  assert.ok(isDict(decode(encode({ a: "b" })).value) && buf((decode(encode({ a: "b" })).value as Map<string, Buffer>).get("a"))?.toString() === "b");
});
