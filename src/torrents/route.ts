import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { request } from "node:http";
import { connect as tcpConnect, isIP, isIPv4, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";
import { config } from "../config.ts";
import { isPublicAddress } from "../public-https.ts";

/**
 * Every packet of the torrent rooms leaves through one of these. Addresses come from links and
 * peers (hostile input), so only public ones are contacted. With a proxy or a VPN interface set,
 * names are resolved through it too and nothing falls back to the server's own address.
 */
export interface UdpPort {
  send(data: Buffer, address: string, port: number): void;
  onMessage(listener: (data: Buffer, address: string, port: number) => void): void;
  close(): void;
}
export interface Route {
  /** `address` is an IP, already resolved with `resolve`. */
  tcp(address: string, port: number, signal: AbortSignal): Promise<Socket>;
  udp(): Promise<UdpPort>;
  resolve(host: string, signal: AbortSignal): Promise<string>;
}

/** Mail, shell and file-transfer ports are never trackers or peers: a link must not make this server knock there. */
const CLOSED_PORTS = new Set([20, 21, 22, 23, 25, 110, 139, 143, 445, 465, 587, 993, 995, 3389]);
let publicAddress = isPublicAddress;
/** Tests only: trackers and peers on this machine. */
export const allowAddresses = (check: (address: string) => boolean) => { publicAddress = check; };
export const reachable = (address: string, port: number) => port > 0 && port < 65536 && !CLOSED_PORTS.has(port) && publicAddress(address);
function check(address: string, port: number): void {
  if (!isIP(address) || !reachable(address, port)) throw new Error("address refused");
}

function dial(options: { host: string; port: number; localAddress?: string }, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = tcpConnect(options);
    const abort = () => socket.destroy(new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", reject);
    socket.once("close", () => { signal.removeEventListener("abort", abort); reject(new Error("closed")); });
    socket.once("connect", () => {
      socket.off("error", reject);
      socket.on("error", () => socket.destroy());
      resolve(socket);
    });
  });
}

function bindUdp(address?: string): Promise<UdpPort> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    socket.once("error", (error) => { socket.close(); reject(error); });
    socket.bind(0, address, () => {
      socket.removeAllListeners("error");
      socket.on("error", () => undefined);
      let open = true;
      resolve({
        send: (data, to, port) => { if (open && isIPv4(to) && reachable(to, port)) socket.send(data, port, to, () => undefined); },
        onMessage: (listener) => void socket.on("message", (data, from) => listener(data, from.address, from.port)),
        close: () => { if (open) { open = false; socket.close(); } },
      });
    });
  });
}

// SOCKS5 (RFC 1928, 1929) ------------------------------------------------------

/** Reads exact amounts; what comes after the handshake stays for the caller. */
function reader(socket: Socket) {
  let pending = Buffer.alloc(0);
  let wake: (() => void) | null = null;
  const onData = (data: Buffer) => { pending = Buffer.concat([pending, data]); wake?.(); };
  const onClose = () => wake?.();
  socket.on("data", onData);
  socket.on("close", onClose);
  return {
    async take(n: number): Promise<Buffer> {
      while (pending.length < n) {
        if (socket.destroyed) throw new Error("proxy closed");
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = null;
      }
      const out = pending.subarray(0, n);
      pending = pending.subarray(n);
      return out;
    },
    done() {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.pause();
      if (pending.length) socket.unshift(pending);
    },
  };
}

const socksAddress = (address: string, port: number): Buffer => {
  const tail = Buffer.alloc(2);
  tail.writeUInt16BE(port);
  if (isIPv4(address)) return Buffer.concat([Buffer.from([1, ...address.split(".").map(Number)]), tail]);
  const [head = "", rest] = address.split("::");
  const groups = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const left = groups(head), right = rest === undefined ? [] : groups(rest);
  const all = [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
  const out = Buffer.alloc(17);
  out[0] = 4;
  all.forEach((g, i) => out.writeUInt16BE(g, 1 + i * 2));
  return Buffer.concat([out, tail]);
};

type Proxy = NonNullable<typeof config.torrents.proxy>;
async function socksCommand(proxy: Proxy, command: 1 | 3, target: Buffer, signal: AbortSignal): Promise<{ socket: Socket; bound: { address: string; port: number } }> {
  const socket = await dial(proxy, signal);
  try {
    const input = reader(socket);
    socket.write(Buffer.from(proxy.username ? [5, 2, 0, 2] : [5, 1, 0]));
    const method = (await input.take(2))[1];
    if (method === 2 && proxy.username) {
      const user = Buffer.from(proxy.username), password = Buffer.from(proxy.password);
      if (user.length > 255 || password.length > 255) throw new Error("proxy credentials too long");
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]));
      if ((await input.take(2))[1] !== 0) throw new Error("proxy refused the credentials");
    } else if (method !== 0) throw new Error("proxy refused the method");
    socket.write(Buffer.concat([Buffer.from([5, command, 0]), target]));
    const head = await input.take(4);
    if (head[0] !== 5 || head[1] !== 0) throw new Error("proxy refused the connection");
    const length = head[3] === 1 ? 4 : head[3] === 4 ? 16 : (await input.take(1))[0]!;
    const raw = await input.take(length);
    const port = (await input.take(2)).readUInt16BE();
    input.done();
    // A relay announced as 0.0.0.0 (or by name) is at the proxy's own address.
    const address = head[3] === 1 && raw.some((b) => b !== 0) ? raw.join(".") : proxy.host;
    return { socket, bound: { address, port } };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function socksRoute(proxy: Proxy): Route {
  const tcp: Route["tcp"] = async (address, port, signal) => {
    check(address, port);
    const { socket } = await socksCommand(proxy, 1, socksAddress(address, port), signal);
    return socket;
  };
  return {
    tcp,
    resolve: overHttps(tcp),
    async udp() {
      const { socket: control, bound } = await socksCommand(proxy, 3, socksAddress("0.0.0.0", 0), AbortSignal.timeout(10_000));
      control.resume();
      const relay = isIP(bound.address) ? bound.address : (await lookup(bound.address, { family: 4 })).address;
      const socket = createSocket("udp4");
      socket.on("error", () => undefined);
      let open = true;
      const close = () => { if (open) { open = false; socket.close(); control.destroy(); } };
      control.once("close", close);
      return {
        send: (data, address, port) => { if (open && isIPv4(address) && reachable(address, port)) socket.send(Buffer.concat([Buffer.from([0, 0, 0]), socksAddress(address, port), data]), bound.port, relay, () => undefined); },
        onMessage: (listener) => void socket.on("message", (data, from) => {
          if (from.address !== relay || from.port !== bound.port || data.length < 10 || data[2] !== 0 || data[3] !== 1) return;
          listener(data.subarray(10), data.subarray(4, 8).join("."), data.readUInt16BE(8));
        }),
        close,
      };
    },
  };
}

// VPN interface ------------------------------------------------------------------

const run = promisify(execFile);
/**
 * The interface's IPv4 address, only while the system really routes it through that interface:
 * a source address alone would still let packets leave by the normal network card.
 */
async function interfaceAddress(name: string): Promise<string> {
  const address = networkInterfaces()[name]?.find((a) => a.family === "IPv4")?.address;
  if (!address) throw new Error("VPN interface is down");
  const { stdout } = await run("ip", ["-4", "route", "get", "1.1.1.1", "from", address], { timeout: 3000 });
  if (!stdout.split(/\s+/).some((word, i, all) => word === "dev" && all[i + 1] === name)) throw new Error("VPN interface has no route");
  return address;
}

function interfaceRoute(name: string): Route {
  const tcp: Route["tcp"] = async (address, port, signal) => {
    check(address, port);
    if (!isIPv4(address)) throw new Error("address refused");
    return dial({ host: address, port, localAddress: await interfaceAddress(name) }, signal);
  };
  return { tcp, resolve: overHttps(tcp), udp: async () => bindUdp(await interfaceAddress(name)) };
}

// Names --------------------------------------------------------------------------

/** DNS over HTTPS through the same proxy or VPN: the normal resolver would show which trackers are asked. */
function overHttps(tcp: Route["tcp"]): Route["resolve"] {
  const known = new Map<string, { address: string; until: number }>();
  return async (host, signal) => {
    if (isIP(host)) return host;
    const kept = known.get(host);
    if (kept && kept.until > Date.now()) return kept.address;
    const socket = await tcp("1.1.1.1", 443, signal);
    const body = await exchange(socket, "cloudflare-dns.com", { host: "cloudflare-dns.com", path: `/dns-query?type=A&name=${encodeURIComponent(host)}`, headers: { accept: "application/dns-json" } }, 65_536, signal);
    const answers = (JSON.parse(body.body.toString("utf8")) as { Answer?: { type: number; data: string }[] }).Answer ?? [];
    const address = answers.find((a) => a.type === 1 && isIPv4(a.data))?.data;
    if (!address) throw new Error("name not found");
    if (known.size > 2000) known.clear();
    known.set(host, { address, until: Date.now() + 10 * 60_000 });
    return address;
  };
}

const direct: Route = {
  tcp: async (address, port, signal) => { check(address, port); return dial({ host: address, port }, signal); },
  udp: () => bindUdp(),
  async resolve(host) {
    if (isIP(host)) return host;
    const addresses = await lookup(host, { all: true });
    const found = addresses.find((a) => a.family === 4) ?? addresses[0];
    if (!found) throw new Error("name not found");
    return found.address;
  },
};

// HTTP ---------------------------------------------------------------------------

function exchange(socket: Socket, tlsName: string | null, options: { host: string; path: string; headers?: Record<string, string> }, max: number, signal: AbortSignal): Promise<{ status: number; location: string | null; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const stream = tlsName ? tlsConnect({ socket, host: tlsName, ...(!isIP(tlsName) && { servername: tlsName }) }) : socket;
    stream.on("error", reject);
    const req = request({ method: "GET", path: options.path, signal, setHost: false, headers: { host: options.host, "user-agent": "Annoy/1.0", "accept-encoding": "identity", connection: "close", ...options.headers }, createConnection: () => stream }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); if ((size += chunk.length) > max) req.destroy(new Error("answer too large")); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, location: res.headers.location ?? null, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    // The proxy handshake leaves the socket paused.
    req.on("socket", (used) => used.resume());
    req.on("close", () => { stream.destroy(); socket.destroy(); });
    req.end();
  });
}

export async function httpGet(route: Route, raw: string, signal: AbortSignal): Promise<Buffer> {
  let url = new URL(raw);
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("address refused");
    const secure = url.protocol === "https:";
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const socket = await route.tcp(await route.resolve(host, signal), Number(url.port) || (secure ? 443 : 80), signal);
    const answer = await exchange(socket, secure ? host : null, { host: url.host, path: url.pathname + url.search }, 2 * 1024 * 1024, signal);
    if (answer.status >= 300 && answer.status < 400 && answer.location) { url = new URL(answer.location, url); continue; }
    if (answer.status !== 200) throw new Error("tracker refused");
    return answer.body;
  }
  throw new Error("too many redirects");
}

let chosen: Route | null = null;
export const route = (): Route => (chosen ??= config.torrents.proxy ? socksRoute(config.torrents.proxy) : config.torrents.interface ? interfaceRoute(config.torrents.interface) : direct);
