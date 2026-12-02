import { request as http } from "node:http";
import { request as https } from "node:https";
import { lookup } from "node:dns/promises";
import { linkUrl, type LinkFetch, type LinkResponse } from "@annoy/protocol";
import { isPublicAddress } from "./public-https.ts";

/**
 * Reads pages that members link, so every step is hostile input: standard ports only, each name is
 * resolved once, every answer must be public, and the connection goes to that very address (no
 * second lookup to rebind). Redirects are followed here, each one checked the same way.
 */
const USER_AGENT = "Mozilla/5.0 (compatible; LinkPreview/1.0)";
const REDIRECTS = 4;
const TIMEOUT_MS = 8000;

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
const resolveName: Resolver = (host) => lookup(host, { all: true });

function once(url: URL, address: { address: string; family: number }, options: Parameters<LinkFetch>[1], signal: AbortSignal): Promise<LinkResponse & { location?: string }> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http)(url, {
      signal,
      agent: false,
      headers: { "user-agent": USER_AGENT, accept: options.accept, "accept-encoding": "identity" },
      lookup: (_host, o, done) => (o.all ? (done as unknown as (e: null, a: unknown[]) => void)(null, [address]) : done(null, address.address, address.family)),
    }, (res) => {
      const status = res.statusCode ?? 0;
      const type = res.headers["content-type"] ?? "";
      const answer = (body: Uint8Array) => resolve({ url: url.href, status, type, body, ...(status >= 300 && status < 400 && res.headers.location && { location: res.headers.location }) });
      const max = status >= 200 && status < 300 ? options.body(type) : 0;
      if (max <= 0) {
        answer(new Uint8Array());
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        answer(Buffer.concat(chunks).subarray(0, max));
        res.destroy();
      };
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= max) finish();
      });
      res.on("end", finish);
      res.on("error", (error) => { if (!settled) reject(error); });
    });
    req.on("error", reject);
    req.end();
  });
}

export function createLinkFetch(resolver: Resolver = resolveName, isPublic: (address: string) => boolean = isPublicAddress, send: typeof once = once): LinkFetch {
  return async (raw, options) => {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let target = raw;
    try {
      for (let hop = 0; hop <= REDIRECTS; hop++) {
        const url = linkUrl(target);
        if (!url) return null;
        const addresses = await resolver(url.hostname);
        if (signal.aborted || !addresses.length || addresses.some((a) => !isPublic(a.address))) return null;
        const res = await send(url, addresses.find((a) => a.family === 4) ?? addresses[0]!, options, signal);
        if (!res.location) return { url: res.url, status: res.status, type: res.type, body: res.body };
        target = new URL(res.location, url).href;
      }
    } catch {
      // Unreachable, refused or too slow: no preview.
    }
    return null;
  };
}
