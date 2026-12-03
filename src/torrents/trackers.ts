import { randomBytes, randomInt } from "node:crypto";
import { buf, decode, isDict, num } from "./bencode.ts";
import { httpGet, type Route } from "./route.ts";

export interface Stats { seeders: number; leechers: number; completed: number }
export interface Peer { address: string; port: number }

/** 20-byte form used on the wire; v2 hashes are cut, as the specification asks. */
export const wireHash = (hex: string) => Buffer.from(hex.slice(0, 40), "hex");
export const PEER_ID = Buffer.concat([Buffer.from("-AY0140-"), randomBytes(12)]);
const UDP_SCRAPE = 70;
const HTTP_SCRAPE = 20;
const count = (n: number | null | undefined) => (typeof n === "number" && n >= 0 && n < 1e9 ? n : 0);
const binary = (b: Buffer) => [...b].map((c) => `%${c.toString(16).padStart(2, "0")}`).join("");

export function compactPeers(raw: Buffer): Peer[] {
  const out: Peer[] = [];
  for (let i = 0; i + 6 <= raw.length; i += 6) out.push({ address: raw.subarray(i, i + 4).join("."), port: raw.readUInt16BE(i + 4) });
  return out;
}

/** One connection to a UDP tracker (BEP 15): connect, then each request with the id it gave. */
async function withUdpTracker<T>(route: Route, url: URL, signal: AbortSignal, work: (ask: (action: number, body: Buffer) => Promise<Buffer>) => Promise<T>): Promise<T> {
  const address = await route.resolve(url.hostname.replace(/^\[|\]$/g, ""), signal);
  const port = Number(url.port) || 80;
  const socket = await route.udp();
  const waiting = new Map<number, (data: Buffer) => void>();
  socket.onMessage((data, from, fromPort) => {
    if (from === address && fromPort === port && data.length >= 8) waiting.get(data.readUInt32BE(4))?.(data);
  });
  const send = async (head: Buffer, action: number, body: Buffer): Promise<Buffer> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const id = randomInt(2 ** 32 - 1);
      const tail = Buffer.alloc(8);
      tail.writeUInt32BE(action);
      tail.writeUInt32BE(id, 4);
      const answer = await new Promise<Buffer | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 5000);
        waiting.set(id, (data) => { clearTimeout(timer); resolve(data); });
        socket.send(Buffer.concat([head, tail, body]), address, port);
      });
      waiting.delete(id);
      if (answer) {
        if (answer.readUInt32BE() !== action) throw new Error("tracker refused");
        return answer.subarray(8);
      }
    }
    throw new Error("tracker silent");
  };
  try {
    const connection = await send(Buffer.from("0000041727101980", "hex"), 0, Buffer.alloc(0));
    if (connection.length < 8) throw new Error("tracker refused");
    const id = Buffer.from(connection.subarray(0, 8));
    return await work((action, body) => send(id, action, body));
  } finally {
    socket.close();
  }
}

function scrapeUrl(tracker: string): URL | null {
  const url = new URL(tracker);
  const at = url.pathname.lastIndexOf("/") + 1;
  if (!url.pathname.startsWith("announce", at)) return null;
  url.pathname = `${url.pathname.slice(0, at)}scrape${url.pathname.slice(at + 8)}`;
  return url;
}

/** Seeders and leechers of many torrents at one tracker. Asking does not put this server in the swarm. */
export async function scrape(route: Route, tracker: string, hashes: readonly string[], signal: AbortSignal): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>();
  const url = new URL(tracker);
  if (url.protocol === "udp:") {
    await withUdpTracker(route, url, signal, async (ask) => {
      for (let i = 0; i < hashes.length; i += UDP_SCRAPE) {
        const batch = hashes.slice(i, i + UDP_SCRAPE);
        const data = await ask(2, Buffer.concat(batch.map(wireHash)));
        batch.forEach((hash, n) => {
          if (data.length >= n * 12 + 12) out.set(hash, { seeders: count(data.readUInt32BE(n * 12)), completed: count(data.readUInt32BE(n * 12 + 4)), leechers: count(data.readUInt32BE(n * 12 + 8)) });
        });
      }
    });
  } else if (url.protocol === "http:" || url.protocol === "https:") {
    const base = scrapeUrl(tracker);
    if (!base) return out;
    for (let i = 0; i < hashes.length; i += HTTP_SCRAPE) {
      const batch = hashes.slice(i, i + HTTP_SCRAPE);
      const query = batch.map((hash) => `info_hash=${binary(wireHash(hash))}`).join("&");
      const root = decode(await httpGet(route, `${base.href}${base.search ? "&" : "?"}${query}`, signal)).value;
      const files = isDict(root) ? root.get("files") : undefined;
      if (!isDict(files)) continue;
      for (const hash of batch) {
        const entry = files.get(wireHash(hash).toString("latin1"));
        if (isDict(entry)) out.set(hash, { seeders: count(num(entry.get("complete"))), leechers: count(num(entry.get("incomplete"))), completed: count(num(entry.get("downloaded"))) });
      }
    }
  }
  return out;
}

/** Peers of a swarm. The tracker lists this server as a participant until the "stopped" that follows. */
export async function announce(route: Route, tracker: string, hash: string, signal: AbortSignal): Promise<Peer[]> {
  const url = new URL(tracker);
  if (url.protocol === "udp:") {
    return withUdpTracker(route, url, signal, async (ask) => {
      const body = (event: number) => {
        const b = Buffer.alloc(82);
        wireHash(hash).copy(b, 0);
        PEER_ID.copy(b, 20);
        b.writeBigUInt64BE(1n, 48);
        b.writeUInt32BE(event, 64);
        b.writeInt32BE(event === 3 ? 0 : 60, 76);
        b.writeUInt16BE(6881, 80);
        return b;
      };
      const data = await ask(1, body(2));
      void ask(1, body(3)).catch(() => undefined);
      return compactPeers(data.subarray(12));
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return [];
  const ask = (event: string, want: number) => httpGet(route, `${url.href}${url.search ? "&" : "?"}info_hash=${binary(wireHash(hash))}&peer_id=${binary(PEER_ID)}&port=6881&uploaded=0&downloaded=0&left=1&compact=1&numwant=${want}&event=${event}`, signal);
  const root = decode(await ask("started", 60)).value;
  void ask("stopped", 0).catch(() => undefined);
  const peers = isDict(root) ? root.get("peers") : undefined;
  if (Array.isArray(peers)) return peers.flatMap((p) => (isDict(p) ? [{ address: buf(p.get("ip"))?.toString("latin1") ?? "", port: num(p.get("port")) ?? 0 }] : []));
  const compact = buf(peers);
  return compact ? compactPeers(compact) : [];
}
