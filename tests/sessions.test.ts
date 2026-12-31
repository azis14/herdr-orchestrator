import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrchError } from "../src/errors";
import type { GitRunner } from "../src/git";
import { newJob, setStage, upsertAgent } from "../src/jobs";
import {
  agyFolderStats,
  agySessions,
  claudeDirName,
  claudeFolderStats,
  claudeSessions,
  cursorDirName,
  cursorFolderStats,
  cursorSessions,
  grokFolderStats,
  grokSessions,
  listFolderEntries,
  listProjects,
  listSessions,
} from "../src/sessions";
import { makeAgyStore, ok, testDeps, testRegistry, ws } from "./fakes";

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `orch-${name}-`));

const user = (text: unknown, cwd: string, ts: string, extra: object = {}) => ({
  type: "user",
  cwd,
  timestamp: ts,
  message: { role: "user", content: text },
  ...extra,
});
const assistant = (text: string, cwd: string, ts: string, extra: object = {}) => ({
  type: "assistant",
  cwd,
  timestamp: ts,
  message: { role: "assistant", content: [{ type: "text", text }] },
  ...extra,
});

/** Writes `<root>/<claudeDirName(dirFor)>/<id>.jsonl`. */
function transcript(root: string, dirFor: string, id: string, entries: unknown[], raw: string[] = []): string {
  const dir = path.join(root, claudeDirName(dirFor));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, [...entries.map((e) => JSON.stringify(e)), ...raw].join("\n") + "\n");
  return file;
}

describe("claudeDirName", () => {
  test("every non-alphanumeric becomes '-'", () => {
    expect(claudeDirName("/home/azis/repos/aura2.0-monorepo")).toBe("-home-azis-repos-aura2-0-monorepo");
  });
});

describe("claudeSessions", () => {
  const F = "/r/shop";

  test("title prefers custom-title, then ai-title, then the first prompt", () => {
    const root = tmp("claude");
    transcript(root, F, "s-custom", [
      user("hello", F, "2026-10-20T07:00:00Z"),
      { type: "ai-title", aiTitle: "Robot title" },
      { type: "custom-title", customTitle: "Mine" },
    ]);
    transcript(root, F, "s-ai", [user("hello", F, "2026-10-20T08:00:00Z"), { type: "ai-title", aiTitle: "Fix tax" }]);
    transcript(root, F, "s-prompt", [
      user("<local-command-caveat>Caveat: ignore</local-command-caveat>", F, "2026-10-20T09:00:00Z"),
      user("<command-name>/clear</command-name>", F, "2026-10-20T09:00:01Z"),
      user([{ type: "text", text: "meta stuff" }], F, "2026-10-20T09:00:02Z", { isMeta: true }),
      user([{ type: "text", text: "Add a status field to the orders API and show it in the order list page please" }], F, "2026-10-20T09:00:03Z"),
    ]);
    const byId = Object.fromEntries(claudeSessions(root, F).map((s) => [s.id, s.title]));
    expect(byId["s-custom"]).toBe("Mine");
    expect(byId["s-ai"]).toBe("Fix tax");
    expect(byId["s-prompt"]).toBe("Add a status field to the orders API and show it in the ord…");
  });

  test("a slash command with arguments is the title; one without is skipped", () => {
    const root = tmp("claude");
    transcript(root, F, "s-cmd", [
      user("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>", F, "2026-10-20T07:00:00Z"),
      user("<command-message>mr-review</command-message>\n<command-name>/mr-review</command-name>\n<command-args>https://x/mr/1</command-args>", F, "2026-10-20T07:00:01Z"),
    ]);
    expect(claudeSessions(root, F)[0].title).toBe("/mr-review https://x/mr/1");
  });

  test("lastAt, branch and lastLine", () => {
    const root = tmp("claude");
    transcript(root, F, "s1", [
      user("go", F, "2026-10-20T07:00:00Z", { gitBranch: "dev" }),
      assistant("Done.\nTests pass, ready for review?", F, "2026-10-20T09:00:00Z", { gitBranch: "feature/x" }),
      { type: "file-history-snapshot", timestamp: "2026-10-21T00:00:00Z" },
    ]);
    const [s] = claudeSessions(root, F);
    expect(s).toEqual({
      id: "s1",
      title: "go",
      lastAt: "2026-10-20T09:00:00.000Z",
      branch: "feature/x",
      lastLine: "Tests pass, ready for review?",
    });
  });

  test("newest first", () => {
    const root = tmp("claude");
    transcript(root, F, "old", [user("a", F, "2026-10-01T00:00:00Z")]);
    transcript(root, F, "new", [user("b", F, "2026-10-05T00:00:00Z")]);
    transcript(root, F, "mid", [user("c", F, "2026-10-03T00:00:00Z")]);
    expect(claudeSessions(root, F).map((s) => s.id)).toEqual(["new", "mid", "old"]);
  });

  test("a session belongs to its first cwd", () => {
    const root = tmp("claude");
    transcript(root, F, "moved", [user("a", F, "2026-10-01T00:00:00Z"), user("b", `${F}/apps/ui`, "2026-10-01T01:00:00Z")]);
    transcript(root, F, "sub", [user("a", `${F}/apps/ui`, "2026-10-01T00:00:00Z")]);
    expect(claudeSessions(root, F).map((s) => s.id)).toEqual(["moved"]);
  });

  test("a colliding dir name doesn't mix projects", () => {
    const root = tmp("claude");
    expect(claudeDirName("/r/a.b")).toBe(claudeDirName("/r/a-b"));
    transcript(root, "/r/a.b", "dot", [user("x", "/r/a.b", "2026-10-01T00:00:00Z")]);
    transcript(root, "/r/a-b", "dash", [user("y", "/r/a-b", "2026-10-02T00:00:00Z")]);
    expect(claudeSessions(root, "/r/a.b").map((s) => s.id)).toEqual(["dot"]);
    expect(claudeSessions(root, "/r/a-b").map((s) => s.id)).toEqual(["dash"]);
  });

  test("skips empty transcripts and corrupt lines", () => {
    const root = tmp("claude");
    transcript(root, F, "empty", [{ type: "file-history-snapshot" }, { type: "mode" }]);
    transcript(root, F, "ok", [user("hi", F, "2026-10-01T00:00:00Z")], ["{not json", '{"type":"user","cwd":']);
    expect(claudeSessions(root, F).map((s) => s.id)).toEqual(["ok"]);
  });

  test("subagent transcripts are not sessions", () => {
    const root = tmp("claude");
    transcript(root, F, "main", [user("hi", F, "2026-10-01T00:00:00Z")]);
    const sub = path.join(root, claudeDirName(F), "main", "subagents");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "agent-1.jsonl"), JSON.stringify(user("sub", F, "2026-10-09T00:00:00Z")) + "\n");
    expect(claudeSessions(root, F).map((s) => s.id)).toEqual(["main"]);
  });

  test("missing dir: no sessions", () => {
    expect(claudeSessions(tmp("claude"), "/r/none")).toEqual([]);
  });
});

describe("claudeFolderStats", () => {
  test("counts transcripts and takes the newest mtime", () => {
    const root = tmp("claude");
    const a = transcript(root, "/r/shop", "a", [user("a", "/r/shop", "2026-10-01T00:00:00Z")]);
    const b = transcript(root, "/r/shop", "b", [user("b", "/r/shop", "2026-10-01T00:00:00Z")]);
    fs.utimesSync(a, new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
    fs.utimesSync(b, new Date("2026-10-03T00:00:00Z"), new Date("2026-10-03T00:00:00Z"));
    expect(claudeFolderStats(root, "/r/shop")).toEqual({ count: 2, lastUsed: new Date("2026-10-03T00:00:00Z") });
  });

  test("missing dir", () => {
    expect(claudeFolderStats(tmp("claude"), "/r/none")).toEqual({ count: 0, lastUsed: null });
  });
});


const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");

/** Creates `<root>/<cursorDirName(folder)>/<id>/store.db` with meta row "0" (unless `meta` is null). */
function makeChat(root: string, folder: string, id: string, meta: object | null, mtime?: Date): string {
  const dir = path.join(root, cursorDirName(folder), id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "store.db");
  const db = new Database(file);
  db.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  db.run("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)");
  if (meta) db.run("INSERT INTO meta (key, value) VALUES (?, ?)", ["0", hex(JSON.stringify(meta))]);
  db.close();
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}

describe("cursorSessions", () => {
  const F = "/r/ocr";

  test("cursorDirName is the md5 of the folder path", () => {
    expect(cursorDirName("/home/azis/repos/aura-ui")).toBe("ad0cd2d926fb6dbc475a65ac3b9e4763");
  });

  test("named chats, newest first", () => {
    const root = tmp("cursor");
    makeChat(root, F, "c-old", { agentId: "c-old", name: "Bank Statement Extraction", createdAt: 1 }, new Date("2026-10-01T00:00:00Z"));
    makeChat(root, F, "c-new", { agentId: "c-new", name: "Invoice OCR", createdAt: 2 }, new Date("2026-10-04T00:00:00Z"));
    expect(cursorSessions(root, F)).toEqual([
      { id: "c-new", title: "Invoice OCR", lastAt: "2026-10-04T00:00:00.000Z" },
      { id: "c-old", title: "Bank Statement Extraction", lastAt: "2026-10-01T00:00:00.000Z" },
    ]);
  });

  test("skips subagent chats", () => {
    const root = tmp("cursor");
    makeChat(root, F, "parent", { agentId: "parent", name: "Main", createdAt: 1 });
    makeChat(root, F, "helper", { agentId: "helper", name: "New Agent", createdAt: 2, subagentInfo: { parentAgentId: "parent" } });
    expect(cursorSessions(root, F).map((s) => s.id)).toEqual(["parent"]);
  });

  test("skips unreadable stores", () => {
    const root = tmp("cursor");
    makeChat(root, F, "good", { agentId: "good", name: "Good", createdAt: 1 });
    makeChat(root, F, "no-meta", null);
    const bad = path.join(root, cursorDirName(F), "garbage");
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, "store.db"), "not a db");
    fs.mkdirSync(path.join(root, cursorDirName(F), "no-store"));
    expect(cursorSessions(root, F).map((s) => s.id)).toEqual(["good"]);
  });

  test("lastAt uses the newer of store.db and store.db-wal", () => {
    const root = tmp("cursor");
    const db = makeChat(root, F, "c1", { agentId: "c1", name: "C", createdAt: 1 }, new Date("2026-10-01T00:00:00Z"));
    fs.writeFileSync(`${db}-wal`, "not a real wal, but not empty");
    fs.utimesSync(`${db}-wal`, new Date("2026-10-06T00:00:00Z"), new Date("2026-10-06T00:00:00Z"));
    expect(cursorSessions(root, F)[0].lastAt).toBe("2026-10-06T00:00:00.000Z");
  });

  test("reading never writes next to the store (WAL-mode stores, like Cursor's)", () => {
    const root = tmp("cursor");
    const dir = path.join(root, cursorDirName(F), "wal");
    fs.mkdirSync(dir, { recursive: true });
    const store = path.join(dir, "store.db");
    const db = new Database(store);
    db.run("PRAGMA journal_mode=WAL");
    db.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    db.run("INSERT INTO meta (key, value) VALUES (?, ?)", ["0", hex(JSON.stringify({ agentId: "wal", name: "Walled", createdAt: 1 }))]);
    db.close();
    const when = new Date("2026-10-02T00:00:00Z");
    fs.utimesSync(store, when, when);
    const before = fs.readdirSync(dir).sort();
    expect(cursorSessions(root, F)).toEqual([{ id: "wal", title: "Walled", lastAt: when.toISOString() }]);
    expect(fs.readdirSync(dir).sort()).toEqual(before);
    expect(fs.statSync(store).mtime).toEqual(when);
  });

  test("an empty -wal doesn't count as use", () => {
    const root = tmp("cursor");
    const store = makeChat(root, F, "c1", { agentId: "c1", name: "C", createdAt: 1 }, new Date("2026-10-01T00:00:00Z"));
    fs.writeFileSync(`${store}-wal`, "");
    fs.utimesSync(`${store}-wal`, new Date("2026-10-09T00:00:00Z"), new Date("2026-10-09T00:00:00Z"));
    expect(cursorSessions(root, F)[0].lastAt).toBe("2026-10-01T00:00:00.000Z");
    expect(cursorFolderStats(root, F).lastUsed).toEqual(new Date("2026-10-01T00:00:00Z"));
  });

  test("missing dir: no sessions", () => {
    expect(cursorSessions(tmp("cursor"), "/r/none")).toEqual([]);
  });
});

describe("agySessions", () => {
  const T1 = "2026-12-01 08:36:43.812732028+00:00";
  const T2 = "2026-12-01 09:00:00.5+00:00";
  const T3 = "2026-11-30 10:00:00+07:00";

  test("conversations of the folder, newest first", () => {
    const root = tmp("agy");
    makeAgyStore(root, [
      { id: "a", title: "Older", modified: T1, uris: ["file:///r/shop"] },
      { id: "b", title: "Newer", modified: T2, uris: ["file:///r/shop"] },
      { id: "c", title: "Elsewhere", modified: T2, uris: ["file:///r/other"] },
    ]);
    expect(agySessions(root, "/r/shop")).toEqual([
      { id: "b", title: "Newer", lastAt: "2026-12-01T09:00:00.500Z" },
      { id: "a", title: "Older", lastAt: "2026-12-01T08:36:43.812Z" },
    ]);
    expect(agySessions(root, "/r/other/")).toEqual([{ id: "c", title: "Elsewhere", lastAt: "2026-12-01T09:00:00.500Z" }]);
  });

  test("an offset other than UTC", () => {
    const root = tmp("agy");
    makeAgyStore(root, [{ id: "a", title: "A", modified: T3, uris: ["file:///r/shop"] }]);
    expect(agySessions(root, "/r/shop")[0].lastAt).toBe("2026-11-30T03:00:00.000Z");
  });

  test("belongs to its first workspace only", () => {
    const root = tmp("agy");
    makeAgyStore(root, [{ id: "a", title: "A", modified: T1, uris: ["file:///r/other", "file:///r/shop"] }]);
    expect(agySessions(root, "/r/shop")).toEqual([]);
  });

  test("matches a percent-encoded folder", () => {
    const root = tmp("agy");
    makeAgyStore(root, [{ id: "a", title: "A", modified: T1, uris: ["file:///r/my%20shop%C3%A9"] }]);
    expect(agySessions(root, "/r/my shopé").map((s) => s.id)).toEqual(["a"]);
  });

  test("sub-conversations are skipped", () => {
    const root = tmp("agy");
    makeAgyStore(root, [
      { id: "child", title: "C", modified: T1, uris: ["file:///r/shop"], parent: "top" },
      { id: "nested", title: "N", modified: T1, uris: ["file:///r/shop"], depth: 1 },
      { id: "top", title: "T", modified: T1, uris: ["file:///r/shop"] },
    ]);
    expect(agySessions(root, "/r/shop").map((s) => s.id)).toEqual(["top"]);
  });

  test("killed conversations stay", () => {
    const root = tmp("agy");
    makeAgyStore(root, [{ id: "k", title: "K", modified: T1, uris: ["file:///r/shop"], killed: true }]);
    expect(agySessions(root, "/r/shop").map((s) => s.id)).toEqual(["k"]);
  });

  test("title falls back to preview, then (untitled)", () => {
    const root = tmp("agy");
    makeAgyStore(root, [
      { id: "p", preview: "Can you   add MCP?", modified: T2, uris: ["file:///r/shop"] },
      { id: "u", modified: T1, uris: ["file:///r/shop"] },
    ]);
    expect(agySessions(root, "/r/shop").map((s) => s.title)).toEqual(["Can you add MCP?", "(untitled)"]);
  });

  test("bad rows are skipped, good ones kept", () => {
    const root = tmp("agy");
    const file = makeAgyStore(root, [{ id: "good", title: "G", modified: T1, uris: ["file:///r/shop"] }]);
    const db = new Database(file);
    const ins = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, last_modified_time, workspace_uris, last_user_input_time) VALUES (?, ?, ?, ?)",
    );
    ins.run("json", T1, "not json", T1);
    ins.run("uri", T1, JSON.stringify(["https://x/r/shop"]), T1);
    ins.run("empty", T1, "[]", T1);
    ins.run("time", "yesterday", JSON.stringify(["file:///r/shop"]), "yesterday");
    db.close();
    expect(agySessions(root, "/r/shop").map((s) => s.id)).toEqual(["good"]);
  });

  test("missing store", () => {
    expect(agySessions(tmp("agy-none"), "/r/shop")).toEqual([]);
    expect(agySessions(path.join(tmp("agy-none"), "nope"), "/r/shop")).toEqual([]);
  });

  test("a store without the table reads as no sessions", () => {
    const root = tmp("agy");
    const db = new Database(path.join(root, "conversation_summaries.db"));
    db.run("CREATE TABLE x (y)");
    db.close();
    expect(agySessions(root, "/r/shop")).toEqual([]);
    const junk = tmp("agy");
    fs.writeFileSync(path.join(junk, "conversation_summaries.db"), "this is not sqlite");
    expect(agySessions(junk, "/r/shop")).toEqual([]);
  });

  test("reading never writes next to the store (WAL mode, like agy's)", () => {
    const root = tmp("agy");
    const file = makeAgyStore(root, [{ id: "w", title: "Walled", modified: T1, uris: ["file:///r/shop"] }], { wal: true });
    const when = new Date("2026-10-02T00:00:00Z");
    fs.utimesSync(file, when, when);
    const before = fs.readdirSync(root).sort();
    expect(agySessions(root, "/r/shop").map((s) => s.id)).toEqual(["w"]);
    expect(fs.readdirSync(root).sort()).toEqual(before);
    expect(fs.statSync(file).mtime).toEqual(when);
  });
});

describe("agyFolderStats", () => {
  test("count and newest use of the folder", () => {
    const root = tmp("agy");
    makeAgyStore(root, [
      { id: "a", title: "A", modified: "2026-12-01 08:00:00+00:00", uris: ["file:///r/shop"] },
      { id: "b", title: "B", modified: "2026-12-01 09:00:00+00:00", uris: ["file:///r/shop"] },
    ]);
    expect(agyFolderStats(root, "/r/shop")).toEqual({ count: 2, lastUsed: new Date("2026-12-01T09:00:00Z") });
    expect(agyFolderStats(tmp("agy-none"), "/r/shop")).toEqual({ count: 0, lastUsed: null });
  });
});

describe("cursorFolderStats", () => {
  test("counts chats and takes the newest mtime", () => {
    const root = tmp("cursor");
    makeChat(root, "/r/ocr", "a", { agentId: "a", name: "A", createdAt: 1 }, new Date("2026-10-01T00:00:00Z"));
    makeChat(root, "/r/ocr", "b", { agentId: "b", name: "B", createdAt: 1 }, new Date("2026-10-02T00:00:00Z"));
    expect(cursorFolderStats(root, "/r/ocr")).toEqual({ count: 2, lastUsed: new Date("2026-10-02T00:00:00Z") });
    expect(cursorFolderStats(root, "/r/none")).toEqual({ count: 0, lastUsed: null });
  });
});

const GROK_A = "11111111-1111-4111-8111-111111111111";
const GROK_B = "22222222-2222-4222-8222-222222222222";
const GROK_C = "33333333-3333-4333-8333-333333333333";

function makeHostSession(
  root: string,
  o: {
    id: string;
    title: string;
    folder: string;
    createdAtMs: number;
    updatedAtMs?: number;
    archived?: boolean;
    lastActiveAt?: string;
  },
) {
  const dir = path.join(root, "agent-host", "sessions", o.id);
  fs.mkdirSync(dir, { recursive: true });
  const meta: Record<string, unknown> = {
    sessionId: o.id,
    title: o.title,
    createdAtMs: o.createdAtMs,
    isArchived: o.archived === true,
    workspacePaths: [o.folder],
  };
  if (o.updatedAtMs !== undefined) meta.updatedAtMs = o.updatedAtMs;
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
  if (o.lastActiveAt) fs.writeFileSync(path.join(dir, "grok-last-active-at"), o.lastActiveAt);
}

function makeLegacySession(root: string, o: { id: string; folder: string; title: string; updatedAt: string }) {
  const dir = path.join(root, "sessions", encodeURIComponent(o.folder), o.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "summary.json"),
    JSON.stringify({
      info: { id: o.id, cwd: o.folder },
      generated_title: o.title,
      updated_at: o.updatedAt,
      num_messages: 1,
      chat_format_version: 1,
    }),
  );
}

function storeListing(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(path.relative(root, p));
      if (e.isDirectory()) walk(p);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

describe("grokSessions", () => {
  const F = "/r/shop";

  test("lists agent-host sessions for the folder, newest first", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Older", folder: F, createdAtMs: 1_000, updatedAtMs: 2_000 });
    makeHostSession(root, { id: GROK_B, title: "Newer", folder: F, createdAtMs: 1_000, updatedAtMs: 3_000 });
    expect(grokSessions(root, F)).toEqual([
      { id: GROK_B, title: "Newer", lastAt: new Date(3_000).toISOString() },
      { id: GROK_A, title: "Older", lastAt: new Date(2_000).toISOString() },
    ]);
  });

  test("lists a legacy session for the folder", () => {
    const root = tmp("grok");
    makeLegacySession(root, { id: GROK_A, folder: F, title: "Legacy", updatedAt: "2026-12-01T09:00:00.000Z" });
    expect(grokSessions(root, F)).toEqual([{ id: GROK_A, title: "Legacy", lastAt: "2026-12-01T09:00:00.000Z" }]);
  });

  test("matches a folder whose path has a space", () => {
    const root = tmp("grok");
    const spaced = "/r/my shop";
    makeHostSession(root, { id: GROK_A, title: "Host", folder: spaced, createdAtMs: Date.parse("2026-12-01T10:00:00.000Z") });
    makeLegacySession(root, { id: GROK_B, folder: spaced, title: "Legacy", updatedAt: "2026-12-01T08:00:00.000Z" });
    expect(grokSessions(root, spaced).map((s) => s.id)).toEqual([GROK_A, GROK_B]);
  });

  test("archived sessions are omitted", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Live", folder: F, createdAtMs: 2_000 });
    makeHostSession(root, { id: GROK_B, title: "Gone", folder: F, createdAtMs: 3_000, archived: true });
    expect(grokSessions(root, F).map((s) => s.id)).toEqual([GROK_A]);
  });

  test("a session in another folder is omitted", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Here", folder: F, createdAtMs: 2_000 });
    makeHostSession(root, { id: GROK_B, title: "There", folder: "/r/other", createdAtMs: 3_000 });
    makeLegacySession(root, { id: GROK_C, folder: "/r/other", title: "Legacy there", updatedAt: "2026-12-01T09:00:00.000Z" });
    expect(grokSessions(root, F).map((s) => s.id)).toEqual([GROK_A]);
  });

  test("duplicate id prefers agent-host", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Host title", folder: F, createdAtMs: 2_000 });
    makeLegacySession(root, { id: GROK_A, folder: F, title: "Legacy title", updatedAt: "2026-12-01T09:00:00.000Z" });
    expect(grokSessions(root, F)).toEqual([{ id: GROK_A, title: "Host title", lastAt: new Date(2_000).toISOString() }]);
  });

  test("an archived host session is not resurrected from the legacy store", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Gone", folder: F, createdAtMs: 2_000, archived: true });
    makeLegacySession(root, { id: GROK_A, folder: F, title: "Legacy resurrect", updatedAt: "2026-12-01T09:00:00.000Z" });
    expect(grokSessions(root, F)).toEqual([]);
  });

  test("a corrupt meta file is skipped", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Good", folder: F, createdAtMs: 2_000 });
    const bad = path.join(root, "agent-host", "sessions", GROK_B);
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, "meta.json"), "{");
    expect(grokSessions(root, F).map((s) => s.id)).toEqual([GROK_A]);
  });

  test("missing store", () => {
    expect(grokSessions(path.join(tmp("grok"), "missing"), F)).toEqual([]);
  });

  test("reading does not create files in the store", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Host", folder: F, createdAtMs: 2_000 });
    makeLegacySession(root, { id: GROK_B, folder: F, title: "Legacy", updatedAt: "2026-12-01T09:00:00.000Z" });
    const before = storeListing(root);
    grokSessions(root, F);
    grokFolderStats(root, F);
    expect(storeListing(root)).toEqual(before);
  });

  test("grokFolderStats count and lastUsed", () => {
    const root = tmp("grok");
    makeHostSession(root, { id: GROK_A, title: "Older", folder: F, createdAtMs: 1_000, updatedAtMs: 2_000 });
    makeHostSession(root, { id: GROK_B, title: "Newer", folder: F, createdAtMs: 1_000, updatedAtMs: 3_000 });
    expect(grokFolderStats(root, F)).toEqual({ count: 2, lastUsed: new Date(3_000) });
    expect(grokFolderStats(root, "/r/none")).toEqual({ count: 0, lastUsed: null });
  });
});

describe("listSessions", () => {
  test("marks sessions a live Herdr agent is running", async () => {
    const { deps } = testDeps({
      "agent list": () => ok({ agents: [{ name: "claude-2", agent: "claude", agent_status: "idle", cwd: "/x", pane_id: "w5:p3", tab_id: "w5:t3", workspace_id: "w5", agent_session: { value: "live" } }] }),
      "workspace list": () => ok({ workspaces: [ws("w5", "shop-api", 2)] }),
    });
    const p = deps.reg.projects[0];
    transcript(deps.claudeProjects, p.path, "live", [user("a", p.path, "2026-10-02T00:00:00Z")]);
    transcript(deps.claudeProjects, p.path, "idle", [user("b", p.path, "2026-10-01T00:00:00Z")]);
    const s = await listSessions(deps, p, deps.reg.agents[0], p.path);
    expect(s.map((x) => [x.id, x.openIn])).toEqual([
      ["live", { agentName: "claude-2", workspace: "shop-api", tabId: "w5:t3" }],
      ["idle", undefined],
    ]);
  });

  test("an agent kind with no session reader is refused", async () => {
    const { deps } = testDeps();
    const p = deps.reg.projects[0];
    const err = await listSessions(deps, p, { name: "aider", kind: "aider", openArgs: [], jobArgs: [] }, p.path).catch((e) => e);
    expect(err).toBeInstanceOf(OrchError);
    expect(err.message).toContain("can't list sessions for agent kind aider");
  });

  test("listSessions with agent kind grok returns those sessions", async () => {
    const { deps } = testDeps();
    const p = deps.reg.projects[0];
    const grok = deps.reg.agents.find((a) => a.kind === "grok")!;
    makeHostSession(deps.grokHome, { id: GROK_A, title: "Older", folder: p.path, createdAtMs: 1_000, updatedAtMs: 2_000 });
    makeHostSession(deps.grokHome, { id: GROK_B, title: "Newer", folder: p.path, createdAtMs: 1_000, updatedAtMs: 3_000 });
    const s = await listSessions(deps, p, grok, p.path);
    expect(s.map((x) => x.id)).toEqual([GROK_B, GROK_A]);
  });
});

/** Fake git listing `p.path` plus the given worktrees (real temp dirs). */
const worktreeGit = (base: string, wts: string[]): GitRunner => async () => ({
  code: 0,
  stdout: [base, ...wts].map((w, i) => `worktree ${w}\nHEAD 1111111\nbranch refs/heads/b${i}\n`).join("\n"),
  stderr: "",
});

function touchSession(root: string, folder: string, id: string, mtime: string) {
  const f = transcript(root, folder, id, [user("x", folder, mtime)]);
  fs.utimesSync(f, new Date(mtime), new Date(mtime));
}

describe("listFolderEntries", () => {
  test("base first, then most recently used, never-used last; withSessions drops empty worktrees", async () => {
    const [wtOld, wtNew, wtNone] = [tmp("wt-old"), tmp("wt-new"), tmp("wt-none")];
    const { deps } = testDeps();
    const p = deps.reg.projects[0];
    deps.git = worktreeGit(p.path, [wtNone, wtOld, wtNew]);
    touchSession(deps.claudeProjects, wtOld, "o1", "2026-10-01T00:00:00Z");
    touchSession(deps.claudeProjects, wtNew, "n1", "2026-10-03T00:00:00Z");
    touchSession(deps.claudeProjects, wtNew, "n2", "2026-10-04T00:00:00Z");
    const all = await listFolderEntries(deps, p, deps.reg.agents[0], { withSessions: false });
    expect(all.map((f) => [f.path, f.sessions, f.lastUsed])).toEqual([
      [p.path, 0, null],
      [wtNew, 2, "2026-10-04T00:00:00.000Z"],
      [wtOld, 1, "2026-10-01T00:00:00.000Z"],
      [wtNone, 0, null],
    ]);
    const used = await listFolderEntries(deps, p, deps.reg.agents[0], { withSessions: true });
    expect(used.map((f) => f.path)).toEqual([p.path, wtNew, wtOld]);
  });

  test("worktree counts match what sessions lists: helper chats and empty transcripts don't count", async () => {
    const [wtHelper, wtEmpty, wtReal] = [tmp("wt-helper"), tmp("wt-empty"), tmp("wt-real")];
    const { deps } = testDeps();
    const p = deps.reg.projects[0];
    deps.git = worktreeGit(p.path, [wtHelper, wtEmpty, wtReal]);
    const cursor = deps.reg.agents[1];
    makeChat(deps.cursorChats, wtHelper, "h", { agentId: "h", name: "New Agent", createdAt: 1, subagentInfo: { parentAgentId: "x" } });
    makeChat(deps.cursorChats, wtReal, "r1", { agentId: "r1", name: "Real", createdAt: 1 }, new Date("2026-10-02T00:00:00Z"));
    makeChat(deps.cursorChats, wtReal, "r2", { agentId: "r2", name: "Helper", createdAt: 1, subagentInfo: { parentAgentId: "r1" } });
    const cur = await listFolderEntries(deps, p, cursor, { withSessions: true });
    expect(cur.map((f) => [f.path, f.sessions])).toEqual([[p.path, 0], [wtReal, 1]]);

    transcript(deps.claudeProjects, wtEmpty, "e", [{ type: "file-history-snapshot" }]);
    const cl = await listFolderEntries(deps, p, deps.reg.agents[0], { withSessions: true });
    expect(cl.map((f) => f.path)).toEqual([p.path]);
  });

  test("labels a job's worktree, live or not; a finished job's isn't labelled", async () => {
    const [wtA, wtB] = [tmp("wt-a"), tmp("wt-b")];
    const { deps } = testDeps({
      "agent list": () => ok({ agents: [{ name: "shop-api-a-1111", agent: "claude", agent_status: "idle", cwd: wtA, pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1" }] }),
    });
    const p = deps.reg.projects[0];
    deps.git = worktreeGit(p.path, [wtA, wtB]);
    const now = new Date(2026, 9, 23);
    const agentAt = (name: string, worktreePath: string) => ({
      project: "shop-api", agent: "claude", agentName: name, workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p1",
      mode: "herdr-worktree" as const, worktreePath, status: "started",
    });
    const a = newJob(deps.root, deps.reg, { slug: "a", title: "A", request: "a", projects: ["shop-api"], now });
    upsertAgent(deps.root, a.id, agentAt("shop-api-a-1111", wtA));
    const b = newJob(deps.root, deps.reg, { slug: "b", title: "B", request: "b", projects: ["shop-api"], now });
    upsertAgent(deps.root, b.id, agentAt("shop-api-b-2222", wtB));
    const entries = await listFolderEntries(deps, p, deps.reg.agents[0], { withSessions: false });
    const job = (dir: string) => entries.find((f) => f.path === dir)?.job;
    expect(job(wtA)).toEqual({ id: a.id, live: true });
    expect(job(wtB)).toEqual({ id: b.id, live: false });
    setStage(deps.root, b.id, "done");
    const after = await listFolderEntries(deps, p, deps.reg.agents[0], { withSessions: false });
    expect(after.find((f) => f.path === wtB)?.job).toBeUndefined();
  });
});

describe("listProjects", () => {
  test("most recently used first, unused last, ties by name", () => {
    const { deps } = testDeps();
    deps.reg = testRegistry(["zeta", "alpha", "mid"]);
    const [zeta, , mid] = deps.reg.projects;
    touchSession(deps.claudeProjects, mid.path, "m", "2026-10-01T00:00:00Z");
    makeChat(deps.cursorChats, zeta.path, "z", { agentId: "z", name: "Z", createdAt: 1 }, new Date("2026-10-05T00:00:00Z"));
    expect(listProjects(deps).map((x) => [x.name, x.lastUsed])).toEqual([
      ["zeta", "2026-10-05T00:00:00.000Z"],
      ["mid", "2026-10-01T00:00:00.000Z"],
      ["alpha", null],
    ]);
  });
});
