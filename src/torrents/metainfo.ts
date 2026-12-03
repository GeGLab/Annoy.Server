import { createHash } from "node:crypto";
import type { TorrentFile } from "@annoy/protocol";
import { buf, decode, encode, isDict, num, type Bdict, type Bvalue } from "./bencode.ts";

export interface Metainfo {
  name: string;
  infoHash: string | null;
  infoHashV2: string | null;
  size: number;
  files: TorrentFile[];
  pieceLength: number;
  pieceCount: number;
  private: boolean;
}

export interface TorrentSource {
  infoHash: string | null;
  infoHashV2: string | null;
  name: string | null;
  size: number | null;
  trackers: string[];
}

export interface TorrentFileData extends Metainfo {
  trackers: string[];
  createdBy: string | null;
  createdAt: string | null;
  comment: string | null;
}

const TRACKERS = 100;
const NAME = 500;
/** Control and text-direction characters could disguise a file name in the list. */
const clean = (text: string, max: number) => text.replace(/[\u0000-\u001f\u007f-\u009f​‎‏‪-‮⁦-⁩﻿]/g, "").trim().slice(0, max).replace(/\p{Surrogate}/gu, "");
const text = (v: Bvalue | undefined, max = NAME): string | null => {
  const b = buf(v);
  return b ? clean(b.toString("utf8"), max) || null : null;
};
const size = (v: Bvalue | undefined): number => {
  const n = num(v);
  if (n === null || n < 0) throw new Error("invalid length");
  return n;
};

export function trackerUrl(raw: string): string | null {
  const url = raw.length <= 2048 ? URL.parse(raw.trim()) : null;
  return url && ["udp:", "http:", "https:", "ws:", "wss:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url.href : null;
}
const trackerList = (raw: (string | null)[]) => [...new Set(raw.flatMap((t) => (t && trackerUrl(t)) || []))].slice(0, TRACKERS);

function v2Files(tree: Bdict, path: string[], out: TorrentFile[]): void {
  for (const [key, node] of tree) {
    if (!isDict(node)) throw new Error("invalid file tree");
    if (key === "") {
      if (!String(buf(node.get("attr")) ?? "").includes("p")) out.push({ path: path.join("/"), size: size(node.get("length")) });
    } else v2Files(node, [...path, clean(Buffer.from(key, "latin1").toString("utf8"), NAME) || "_"], out);
  }
}

/** The info dictionary: the bytes whose hash names the torrent. */
export function parseInfo(raw: Buffer): Metainfo {
  const { value: info, end } = decode(raw);
  if (!isDict(info) || end !== raw.length) throw new Error("invalid info");
  const name = text(info.get("name.utf-8")) ?? text(info.get("name"));
  const pieceLength = num(info.get("piece length"));
  if (!name || !pieceLength || pieceLength <= 0) throw new Error("invalid info");
  const pieces = buf(info.get("pieces"));
  const tree = info.get("file tree");
  const v2 = num(info.get("meta version")) === 2 && isDict(tree);
  if (!pieces && !v2) throw new Error("invalid info");
  if (pieces && pieces.length % 20) throw new Error("invalid pieces");
  const files: TorrentFile[] = [];
  if (v2) v2Files(tree, [], files);
  else if (Array.isArray(info.get("files"))) {
    for (const entry of info.get("files") as Bvalue[]) {
      if (!isDict(entry)) throw new Error("invalid file");
      const parts = entry.get("path.utf-8") ?? entry.get("path");
      if (!Array.isArray(parts) || !parts.length) throw new Error("invalid path");
      const path = parts.map((part) => text(part) ?? "_").join("/");
      const padding = String(buf(entry.get("attr")) ?? "").includes("p") || /(^|\/)_____padding_file_/.test(path);
      const length = size(entry.get("length"));
      if (!padding) files.push({ path, size: length });
    }
  } else files.push({ path: name, size: size(info.get("length")) });
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (!Number.isSafeInteger(total)) throw new Error("invalid length");
  return {
    name,
    infoHash: pieces ? createHash("sha1").update(raw).digest("hex") : null,
    infoHashV2: v2 ? createHash("sha256").update(raw).digest("hex") : null,
    size: total,
    files,
    pieceLength,
    pieceCount: pieces ? pieces.length / 20 : files.reduce((sum, f) => sum + Math.ceil(f.size / pieceLength), 0),
    private: num(info.get("private")) === 1,
  };
}

export function parseTorrentFile(raw: Buffer): TorrentFileData {
  const { value: root, spans } = decode(raw);
  const span = spans.get("info");
  if (!isDict(root) || !span) throw new Error("not a torrent");
  const tiers = root.get("announce-list");
  const announce = [root.get("announce"), ...(Array.isArray(tiers) ? tiers.flatMap((tier) => (Array.isArray(tier) ? tier : [])) : [])];
  const date = num(root.get("creation date"));
  return {
    ...parseInfo(raw.subarray(...span)),
    trackers: trackerList(announce.map((t) => buf(t)?.toString("utf8") ?? null)),
    createdBy: text(root.get("created by")),
    createdAt: date !== null && date > 0 && date < 8.64e12 ? new Date(date * 1000).toISOString() : null,
    comment: text(root.get("comment"), 2000),
  };
}

/** A .torrent made from the metadata peers gave; null for v2, whose piece layers peers do not send this way. */
export function buildTorrentFile(info: Buffer, meta: Metainfo, trackers: readonly string[]): Buffer | null {
  if (meta.infoHashV2) return null;
  const parts = trackers.length ? [encode("announce"), encode(trackers[0]!), encode("announce-list"), encode(trackers.map((t) => [t]))] : [];
  return Buffer.concat([Buffer.from("d"), ...parts, encode("info"), info, Buffer.from("e")]);
}

function base32(value: string): string {
  let bits = 0, acc = 0;
  const out: number[] = [];
  for (const c of value.toUpperCase()) {
    acc = (acc << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; }
  }
  return Buffer.from(out).toString("hex");
}

export function parseMagnet(raw: string): TorrentSource | null {
  const match = /^magnet:\?(.+)$/is.exec(raw.trim());
  if (!match) return null;
  const params = new URLSearchParams(match[1]);
  let infoHash: string | null = null, infoHashV2: string | null = null;
  const trackers: string[] = [];
  for (const [key, value] of params) {
    if (/^xt(\.\d+)?$/.test(key)) {
      const v1 = /^urn:btih:([a-f0-9]{40}|[a-z2-7]{32})$/i.exec(value)?.[1];
      if (v1) infoHash ??= v1.length === 40 ? v1.toLowerCase() : base32(v1);
      infoHashV2 ??= /^urn:btmh:1220([a-f0-9]{64})$/i.exec(value)?.[1]?.toLowerCase() ?? null;
    } else if (/^tr(\.\d+)?$/.test(key)) trackers.push(value);
  }
  if (!infoHash && !infoHashV2) return null;
  const length = Number(params.get("xl") ?? "");
  return { infoHash, infoHashV2, name: clean(params.get("dn") ?? "", NAME) || null, size: Number.isSafeInteger(length) && length > 0 ? length : null, trackers: trackerList(trackers) };
}

export function buildMagnet(t: TorrentSource): string {
  const parts = [t.infoHash && `xt=urn:btih:${t.infoHash}`, t.infoHashV2 && `xt=urn:btmh:1220${t.infoHashV2}`, t.name && `dn=${encodeURIComponent(t.name)}`, t.size && `xl=${t.size}`, ...t.trackers.map((tr) => `tr=${encodeURIComponent(tr)}`)];
  return `magnet:?${parts.filter(Boolean).join("&")}`;
}

/** A tracker address with a personal key in it: whoever has the link can act as that account. */
export function hasPasskey(tracker: string): boolean {
  const url = URL.parse(tracker);
  if (!url) return false;
  if ([...url.searchParams.keys()].some((key) => /pass|auth|key|token|secret|uid|pid/i.test(key))) return true;
  return [...url.hostname.split("."), ...url.pathname.split("/"), ...url.searchParams.values()].some((part) => /^[a-z0-9_-]{16,}$/i.test(part) && /\d/.test(part) && /[a-z]/i.test(part)) || /\/\d{16,}(\/|$)/.test(url.pathname);
}
