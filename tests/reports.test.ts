import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

const directory = await mkdtemp(join(tmpdir(), "annoy-reports-"));
process.env.ANNOY_ACCOUNT_MODE = "local";
process.env.ANNOY_DATA_DIR = directory;

const { db, run, one } = await import("../src/db.ts");
const { createSession } = await import("../src/auth.ts");
const { serverRoutes } = await import("../src/routes/servers.ts");
const { channelRoutes } = await import("../src/routes/channels.ts");
const { torrentRoutes } = await import("../src/torrents.ts");
const { reportRoutes } = await import("../src/reports.ts");
const { HttpError } = await import("../src/errors.ts");
const { DEFAULT_EVERYONE_PERMISSIONS, Permission, REPORT_EXISTS } = await import("@annoy/protocol");

const app = Fastify();
await app.register((await import("@fastify/multipart")).default);
app.setErrorHandler((e, _req, reply) => reply.status(e instanceof HttpError ? e.status : ((e as { statusCode?: number }).statusCode ?? 500)).send({ error: (e as { code?: string }).code, message: (e as Error).message }));
serverRoutes(app);
channelRoutes(app);
torrentRoutes(app);
reportRoutes(app);
const people = ["owner", "mod", "ana", "bia", "caio"];
const tokens: Record<string, string> = {};
for (const id of people) {
  run("INSERT INTO users(id,username,display_name,password_hash,created_at) VALUES(?,?,?,'!','2026-01-01')", id, id, id);
  tokens[id] = createSession(id);
}
run("INSERT INTO servers(id,name,owner_id,created_at) VALUES('s','s','owner','2026-01-01')");
run("INSERT INTO roles(id,server_id,name,permissions,position) VALUES('s','s','everyone',?,0),('m','s','mod',?,1)", DEFAULT_EVERYONE_PERMISSIONS | Permission.VIEW_TORRENTS | Permission.ADD_TORRENTS, Permission.MANAGE_MESSAGES);
for (const id of people) run("INSERT INTO members(server_id,user_id,joined_at) VALUES('s',?,'2026-01-01')", id);
run("INSERT INTO member_roles(server_id,user_id,role_id) VALUES('s','mod','m')");
const call = (method: "GET" | "POST" | "PUT", url: string, user: string, payload?: object) => app.inject({ method, url, headers: { authorization: `Bearer ${tokens[user]}` }, ...(payload && { payload }) });
const room = async (type: string, name: string) => {
  const res = await call("POST", "/servers/s/channels", "owner", { name, type, ...(type === "torrent" && { torrentNetwork: "off" }) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as { id: string };
};
const share = async (channelId: string, names: string[], user = "caio") => {
  const b = "----annoy";
  const payload = [...names.flatMap((name) => [`--${b}`, `Content-Disposition: form-data; name="file"; filename="${name}"`, "Content-Type: application/octet-stream", "", "bytes of " + name]), `--${b}--`, ""].join("\r\n");
  const res = await app.inject({ method: "POST", url: `/channels/${channelId}/messages`, headers: { authorization: `Bearer ${tokens[user]}`, "content-type": `multipart/form-data; boundary=${b}` }, payload });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as { id: string; attachments: { id: string; url: string }[] };
};
const report = (channelId: string, kind: string, itemId: string, user: string, reason = "copyright", details?: string) =>
  call("POST", `/channels/${channelId}/reports`, user, { kind, itemId, reason, ...(details !== undefined && { details }) });
const files = async (channelId: string, user: string) => (await call("GET", `/channels/${channelId}/files`, user)).json() as { files: { attachment: { id: string; hidden?: boolean } }[]; total: number };
const reports = async (user: string) => {
  const res = await call("GET", "/servers/s/reports", user);
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as { threshold: number; items: { kind: string; itemId: string; hidden: boolean; name: string; reports: { reporter: { id: string } | null; reason: string; details: string }[] }[] };
};
after(async () => {
  await app.close();
  db.close();
  await rm(directory, { recursive: true, force: true });
});

test("a file is hidden from everyone but moderators after the threshold, and comes back when kept", async () => {
  const filesRoom = await room("files", "arquivos");
  const message = await share(filesRoom.id, ["filme.mkv"]);
  const file = message.attachments[0]!;
  assert.equal((await reports("owner")).threshold, 5, "five reports by default");
  assert.equal((await call("PUT", "/servers/s/reports/threshold", "mod", { threshold: 2 })).statusCode, 403, "moderators do not choose the threshold");
  assert.equal((await call("PUT", "/servers/s/reports/threshold", "owner", { threshold: 2 })).statusCode, 200);

  const first = await report(filesRoom.id, "file", file.id, "ana", "copyright", "Filme em cartaz");
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json(), { hidden: false });
  const again = await report(filesRoom.id, "file", file.id, "ana", "other");
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().error, REPORT_EXISTS);
  assert.equal((await files(filesRoom.id, "bia")).total, 1, "one report does not hide it");

  assert.deepEqual((await report(filesRoom.id, "file", file.id, "bia", "malware")).json(), { hidden: true });
  assert.equal((await files(filesRoom.id, "bia")).total, 0, "hidden from members");
  assert.equal((await files(filesRoom.id, "caio")).total, 0, "hidden from whoever shared it");
  assert.equal((await call("GET", file.url.replace(/^\/api/, ""), "bia")).statusCode, 404, "members cannot download it");
  assert.equal((await report(filesRoom.id, "file", file.id, "owner")).statusCode, 200, "a moderator still sees it and can report it");
  assert.equal((await files(filesRoom.id, "mod")).files[0]?.attachment.hidden, true, "moderators see it marked");
  assert.equal((await call("GET", file.url.replace(/^\/api/, ""), "mod")).statusCode, 200, "moderators can open it to decide");

  assert.deepEqual((await reports("bia")).items, [], "members do not see reports");
  const listed = (await reports("mod")).items;
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.name, "filme.mkv");
  assert.equal(listed[0]!.hidden, true);
  assert.deepEqual(listed[0]!.reports.map((r) => [r.reporter?.id, r.reason]).sort(), [["ana", "copyright"], ["bia", "malware"], ["owner", "copyright"]]);
  assert.equal(listed[0]!.reports.find((r) => r.reporter?.id === "ana")!.details, "Filme em cartaz");

  assert.equal((await call("POST", "/servers/s/reports/resolve", "bia", { kind: "file", itemId: file.id, action: "keep" })).statusCode, 404, "members cannot review");
  assert.equal((await call("POST", "/servers/s/reports/resolve", "mod", { kind: "file", itemId: file.id, action: "keep" })).statusCode, 200);
  assert.equal((await files(filesRoom.id, "bia")).total, 1, "kept: visible again");
  assert.deepEqual((await reports("mod")).items, []);
  assert.equal((await report(filesRoom.id, "file", file.id, "ana")).statusCode, 200, "reports count again from zero");
});

test("removing a reported file deletes only that file, and the share once it has none left", async () => {
  const filesRoom = await room("files", "outros");
  const message = await share(filesRoom.id, ["a.bin", "b.bin"]);
  const [a, b] = message.attachments;
  await report(filesRoom.id, "file", a!.id, "ana");
  assert.equal((await call("POST", "/servers/s/reports/resolve", "mod", { kind: "file", itemId: a!.id, action: "remove" })).statusCode, 200);
  assert.deepEqual((await files(filesRoom.id, "bia")).files.map((f) => f.attachment.id), [b!.id]);
  assert.equal((await call("GET", a!.url.replace(/^\/api/, ""), "mod")).statusCode, 404);
  await report(filesRoom.id, "file", b!.id, "ana");
  await call("POST", "/servers/s/reports/resolve", "owner", { kind: "file", itemId: b!.id, action: "remove" });
  assert.equal(one("SELECT 1 FROM messages WHERE id = ?", message.id), undefined);
  assert.equal(one("SELECT 1 FROM content_reports WHERE item_id IN (?, ?)", a!.id, b!.id), undefined);
});

test("torrents are hidden and removed the same way", async () => {
  const torrentRoom = await room("torrent", "torrents");
  const added = await call("POST", `/channels/${torrentRoom.id}/torrents`, "caio", { magnet: `magnet:?xt=urn:btih:${"ab".repeat(20)}&dn=jogo` });
  assert.equal(added.statusCode, 200, added.body);
  const torrent = added.json() as { id: string };
  const list = async (user: string) => (await call("GET", `/channels/${torrentRoom.id}/torrents`, user)).json() as { torrents: { id: string; hidden?: boolean }[]; total: number };
  await report(torrentRoom.id, "torrent", torrent.id, "ana", "illegal");
  assert.equal((await list("bia")).total, 1);
  await report(torrentRoom.id, "torrent", torrent.id, "bia", "copyright");
  assert.equal((await list("bia")).total, 0, "hidden from members");
  assert.equal((await call("GET", `/channels/${torrentRoom.id}/torrents/${torrent.id}/files`, "bia")).statusCode, 404);
  assert.equal((await list("mod")).torrents[0]?.hidden, true);
  assert.equal((await reports("mod")).items.find((i) => i.kind === "torrent")?.name, "jogo");

  // Raising the threshold shows it again; lowering hides it again.
  await call("PUT", "/servers/s/reports/threshold", "owner", { threshold: 3 });
  assert.equal((await list("bia")).total, 1);
  await call("PUT", "/servers/s/reports/threshold", "owner", { threshold: 2 });
  assert.equal((await list("bia")).total, 0);

  assert.equal((await call("POST", "/servers/s/reports/resolve", "mod", { kind: "torrent", itemId: torrent.id, action: "remove" })).statusCode, 200);
  assert.equal(one("SELECT 1 FROM torrents WHERE id = ?", torrent.id), undefined);
  assert.equal((await reports("mod")).items.filter((i) => i.kind === "torrent").length, 0);
});

test("reports are checked", async () => {
  const filesRoom = await room("files", "checagem");
  const text = await room("text", "conversa");
  const file = (await share(filesRoom.id, ["x.bin"])).attachments[0]!;
  assert.equal((await report(text.id, "file", file.id, "ana")).statusCode, 400, "only file and torrent rooms");
  assert.equal((await report(filesRoom.id, "torrent", file.id, "ana")).statusCode, 400, "kind must match the room");
  assert.equal((await report(filesRoom.id, "file", "missing", "ana")).statusCode, 404);
  assert.equal((await report(filesRoom.id, "file", file.id, "ana", "spam")).statusCode, 400, "only the listed reasons");
  assert.equal((await report(filesRoom.id, "file", file.id, "ana", "other", "x".repeat(501))).statusCode, 400, "details up to 500");
  assert.equal((await call("PUT", "/servers/s/reports/threshold", "owner", { threshold: 0 })).statusCode, 400);
  assert.equal((await call("PUT", "/servers/s/reports/threshold", "owner", { threshold: 101 })).statusCode, 400);
});
