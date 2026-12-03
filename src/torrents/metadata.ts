import { createHash, randomBytes } from "node:crypto";
import { buf, decode, encode, isDict, num } from "./bencode.ts";
import { reachable, type Route } from "./route.ts";
import { announce, compactPeers, PEER_ID, wireHash, type Peer } from "./trackers.ts";

// Metadata of a magnet link (BEP 9 and 10): peers send the info dictionary, checked against the hash.
// This server never asks for, stores or sends a piece of the content.

const TOTAL_MS = 30_000;
const PEER_MS = 8000;
const PARALLEL = 16;
const PEERS_MAX = 300;
const INFO_MAX = 10 * 1024 * 1024;
const BLOCK = 16_384;
const MESSAGE_MAX = 2 * 1024 * 1024;
const BOOTSTRAP: [string, number][] = [["router.bittorrent.com", 6881], ["dht.transmissionbt.com", 6881], ["router.utorrent.com", 6881]];
let bootstrap = BOOTSTRAP;
/** Tests only. */
export const setBootstrap = (nodes: [string, number][]) => { bootstrap = nodes; };

/** get_peers on the DHT (BEP 5), as a read-only node: it only asks. */
async function fromDht(route: Route, hash: Buffer, found: (peers: Peer[]) => void, signal: AbortSignal): Promise<void> {
  const socket = await route.udp();
  const id = randomBytes(20);
  const seen = new Set<string>();
  const open = new Set<string>();
  const nodes: { id: Buffer; address: string; port: number }[] = [];
  const closer = (a: Buffer, b: Buffer) => {
    for (let i = 0; i < 20; i++) { const d = (a[i]! ^ hash[i]!) - (b[i]! ^ hash[i]!); if (d) return d; }
    return 0;
  };
  const ask = (address: string, port: number) => {
    const key = `${address}:${port}`;
    if (seen.has(key) || seen.size > 400 || !reachable(address, port)) return;
    seen.add(key);
    const t = randomBytes(4);
    open.add(t.toString("hex"));
    socket.send(encode({ t, y: "q", q: "get_peers", ro: 1, a: { id, info_hash: hash } }), address, port);
  };
  socket.onMessage((data) => {
    try {
      const { value } = decode(data);
      if (!isDict(value) || !open.delete(buf(value.get("t"))?.toString("hex") ?? "")) return;
      const r = value.get("r");
      if (!isDict(r)) return;
      const values = r.get("values");
      if (Array.isArray(values)) found(values.flatMap((v) => (buf(v)?.length === 6 ? compactPeers(buf(v)!) : [])));
      const raw = buf(r.get("nodes"));
      for (let i = 0; raw && i + 26 <= raw.length; i += 26) nodes.push({ id: Buffer.from(raw.subarray(i, i + 20)), ...compactPeers(raw.subarray(i + 20, i + 26))[0]! });
    } catch { /* Not a DHT answer. */ }
  });
  try {
    await Promise.all(bootstrap.map(async ([host, port]) => ask(await route.resolve(host, signal), port)).map((p) => p.catch(() => undefined)));
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      nodes.sort((a, b) => closer(a.id, b.id));
      for (const node of nodes.splice(0, 8)) ask(node.address, node.port);
      nodes.length = Math.min(nodes.length, 200);
    }
  } finally {
    socket.close();
  }
}

async function fromPeer(route: Route, peer: Peer, hash: Buffer, verify: (info: Buffer) => boolean, outer: AbortSignal): Promise<Buffer> {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(PEER_MS)]);
  const socket = await route.tcp(peer.address, peer.port, signal);
  return new Promise<Buffer>((resolve, reject) => {
    let pending = Buffer.alloc(0);
    let greeted = false;
    let theirId = 0;
    let blocks: (Buffer | undefined)[] = [];
    let total = 0;
    const finish = (error: Error | null, info?: Buffer) => { signal.removeEventListener("abort", stop); socket.destroy(); if (info) resolve(info); else reject(error ?? new Error("no metadata")); };
    const stop = () => finish(new Error("peer too slow"));
    const extended = (id: number, body: Buffer) => {
      const head = Buffer.alloc(6);
      head.writeUInt32BE(body.length + 2);
      head[4] = 20;
      head[5] = id;
      socket.write(Buffer.concat([head, body]));
    };
    const onExtended = (kind: number, body: Buffer) => {
      const { value, end } = decode(body);
      if (!isDict(value)) return;
      if (kind === 0) {
        const m = value.get("m");
        theirId = (isDict(m) && num(m.get("ut_metadata"))) || 0;
        total = num(value.get("metadata_size")) ?? 0;
        if (theirId < 1 || theirId > 255 || total < 1 || total > INFO_MAX || blocks.length) return finish(null);
        blocks = Array<Buffer | undefined>(Math.ceil(total / BLOCK)).fill(undefined);
        blocks.forEach((_, piece) => extended(theirId, encode({ msg_type: 0, piece })));
      } else if (kind === 1) {
        const piece = num(value.get("piece")) ?? -1;
        if (num(value.get("msg_type")) === 2) return finish(null);
        if (num(value.get("msg_type")) !== 1 || piece < 0 || piece >= blocks.length) return;
        const data = body.subarray(end);
        if (data.length !== (piece === blocks.length - 1 ? total - piece * BLOCK : BLOCK)) return finish(null);
        blocks[piece] = Buffer.from(data);
        if (blocks.every(Boolean)) { const info = Buffer.concat(blocks as Buffer[]); finish(null, verify(info) ? info : undefined); }
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    socket.on("close", () => finish(null));
    socket.on("data", (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      try {
        if (!greeted) {
          if (pending.length < 68) return;
          if (pending[0] !== 19 || !pending.subarray(28, 48).equals(hash) || !(pending[25]! & 0x10)) return finish(null);
          greeted = true;
          pending = pending.subarray(68);
          extended(0, encode({ m: { ut_metadata: 1 } }));
        }
        while (pending.length >= 4) {
          const length = pending.readUInt32BE();
          if (length > MESSAGE_MAX) return finish(null);
          if (pending.length < 4 + length) return;
          const message = pending.subarray(4, 4 + length);
          pending = pending.subarray(4 + length);
          if (length > 2 && message[0] === 20) onExtended(message[1]!, message.subarray(2));
        }
      } catch { finish(null); }
    });
    const reserved = Buffer.alloc(8);
    reserved[5] = 0x10;
    socket.write(Buffer.concat([Buffer.from([19]), Buffer.from("BitTorrent protocol"), reserved, hash, PEER_ID]));
    socket.resume();
  });
}

export async function fetchMetadata(route: Route, source: { infoHash: string | null; infoHashV2: string | null; trackers: readonly string[] }): Promise<Buffer | null> {
  const name = source.infoHash ?? source.infoHashV2!;
  const hash = wireHash(name);
  const verify = (info: Buffer) => createHash(source.infoHash ? "sha1" : "sha256").update(info).digest("hex") === name;
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(TOTAL_MS)]);
  const seen = new Set<string>();
  const queue: Peer[] = [];
  let active = 0;
  return new Promise<Buffer | null>((resolve) => {
    const finish = (info: Buffer | null) => { resolve(info); stop.abort(); };
    signal.addEventListener("abort", () => finish(null), { once: true });
    const pump = () => {
      while (active < PARALLEL && queue.length && !signal.aborted) {
        active++;
        void fromPeer(route, queue.shift()!, hash, verify, signal).then(finish, () => undefined).finally(() => { active--; pump(); });
      }
    };
    const found = (peers: Peer[]) => {
      for (const peer of peers) {
        const key = `${peer.address}:${peer.port}`;
        if (seen.size >= PEERS_MAX || seen.has(key) || !reachable(peer.address, peer.port)) continue;
        seen.add(key);
        queue.push(peer);
      }
      pump();
    };
    for (const tracker of source.trackers.slice(0, 10)) void announce(route, tracker, name, signal).then(found, () => undefined);
    void fromDht(route, hash, found, signal).catch(() => undefined);
  });
}
