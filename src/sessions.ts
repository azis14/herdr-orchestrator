import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Deps } from "../orch";
import { lastMessage, newest, readEntries, type Entry } from "./activity";
import { OrchError } from "./errors";
import { listFolders, type Folder } from "./folders";
import { openJobs } from "./jobs";
import type { AgentDef, Project } from "./registry";

/** A past agent conversation that can be resumed. */
export interface Session {
  id: string;
  title: string;
  /** ISO time it last did something. */
  lastAt: string;
  branch?: string;
  lastLine?: string;
  /** Set when a live Herdr agent is running this session. */
  openIn?: { agentName: string; workspace: string; tabId: string };
}

/** Cheap per-folder numbers for ordering: how many sessions, and roughly when it was last used. */
export interface FolderStats {
  count: number;
  lastUsed: Date | null;
}

const TITLE_MAX = 60;

const shorten = (s: string, max = TITLE_MAX) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

function newestMtime(files: string[]): Date | null {
  let max: number | null = null;
  for (const f of files) {
    try {
      const t = fs.statSync(f).mtimeMs;
      if (max === null || t > max) max = t;
    } catch {
      // gone since listing
    }
  }
  return max === null ? null : new Date(max);
}

// --- Claude ---------------------------------------------------------------------------------------

type ClaudeEntry = Entry & {
  cwd?: string;
  gitBranch?: string;
  isMeta?: boolean;
  customTitle?: string;
  aiTitle?: string;
};

/** Claude's project-dir name for a folder: every non-alphanumeric char becomes "-". */
export function claudeDirName(folder: string): string {
  return folder.replace(/[^a-zA-Z0-9]/g, "-");
}

function claudeTranscripts(claudeProjects: string, folder: string): string[] {
  const dir = path.join(claudeProjects, claudeDirName(folder));
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** Text of a user entry's prompt, or undefined for tool results and empty content. */
function promptText(e: ClaudeEntry): string | undefined {
  const c = e.message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return undefined;
  const text = (c as { type?: string; text?: unknown }[]).find((b) => b?.type === "text" && typeof b.text === "string");
  return text?.text as string | undefined;
}

/**
 * The first thing the user actually typed: not a caveat or meta entry. A slash command counts only with
 * arguments (`/mr-review <url>`), so `/clear` and the like are skipped.
 */
function firstPrompt(entries: ClaudeEntry[]): string | undefined {
  for (const e of entries) {
    if (e.type !== "user" || e.isMeta) continue;
    const text = promptText(e)?.trim();
    if (!text || /^(<local-command|Caveat:)/.test(text)) continue;
    if (/^<command-/.test(text)) {
      const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1].trim();
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim();
      if (name && args) return `${name} ${args}`;
      continue;
    }
    return text;
  }
  return undefined;
}

function claudeTitle(entries: ClaudeEntry[]): string {
  const custom = entries.findLast((e) => e.type === "custom-title" && e.customTitle)?.customTitle;
  const ai = entries.findLast((e) => e.type === "ai-title" && e.aiTitle)?.aiTitle;
  return shorten(custom ?? ai ?? firstPrompt(entries) ?? "(untitled)");
}

/**
 * Claude sessions launched in exactly `folder`, newest first. A session's folder is the `cwd` of its first entry
 * that has one; the dir name alone can't tell (`a.b` and `a-b` share one). Sessions with no activity are skipped.
 */
export function claudeSessions(claudeProjects: string, folder: string): Session[] {
  const sessions: Session[] = [];
  for (const file of claudeTranscripts(claudeProjects, folder)) {
    const entries = readEntries(file) as ClaudeEntry[];
    if (entries.find((e) => typeof e.cwd === "string")?.cwd !== folder) continue;
    const at = newest(entries);
    if (at === null) continue;
    const s: Session = { id: path.basename(file, ".jsonl"), title: claudeTitle(entries), lastAt: new Date(at).toISOString() };
    const branch = entries.findLast((e) => typeof e.gitBranch === "string" && e.gitBranch)?.gitBranch;
    if (branch) s.branch = branch;
    const line = lastMessage(entries);
    if (line) s.lastLine = line;
    sessions.push(s);
  }
  return sessions.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

/** Transcript count and newest transcript mtime for `folder`. For ordering only: no parsing. */
export function claudeFolderStats(claudeProjects: string, folder: string): FolderStats {
  const files = claudeTranscripts(claudeProjects, folder);
  return { count: files.length, lastUsed: newestMtime(files) };
}

// --- Cursor ---------------------------------------------------------------------------------------

/** Cursor's chat-dir name for a folder: the md5 hex of its path. */
export function cursorDirName(folder: string): string {
  return new Bun.CryptoHasher("md5").update(folder).digest("hex");
}

function cursorChatDirs(cursorChats: string, folder: string): string[] {
  const dir = path.join(cursorChats, cursorDirName(folder));
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

interface CursorMeta {
  name?: string;
  createdAt?: number;
  subagentInfo?: unknown;
}

/**
 * Runs `read` on a copy of the SQLite `store` (and its `-wal`, when it holds anything) in a temp dir; null if the
 * store is missing or `read` throws (locked, corrupt, not a database, another schema). Agent stores are in WAL
 * mode, where even a read-only open creates or touches `-wal` and `-shm` next to the store, so the original is
 * never opened.
 */
function readStoreCopy<T>(store: string, read: (db: Database) => T): T | null {
  if (!fs.existsSync(store)) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-store-read-"));
  let db: Database | undefined;
  try {
    const copy = path.join(tmp, "store.db");
    fs.copyFileSync(store, copy);
    if (fileSize(`${store}-wal`) > 0) fs.copyFileSync(`${store}-wal`, `${copy}-wal`);
    db = new Database(copy);
    return read(db);
  } catch {
    return null;
  } finally {
    db?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The chat's meta row "0" (hex-encoded JSON). null if the store can't be read or has none. */
function readCursorMeta(store: string): CursorMeta | null {
  return readStoreCopy(store, (db) => {
    const row = db.query("SELECT value FROM meta WHERE key = '0'").get() as { value?: string } | null;
    if (!row?.value) return null;
    const meta = JSON.parse(Buffer.from(row.value, "hex").toString("utf8"));
    return meta && typeof meta === "object" ? (meta as CursorMeta) : null;
  });
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** When the chat was last written: `store.db`, or its `-wal` if that holds anything (an empty one says nothing). */
function cursorStoreFiles(dir: string): string[] {
  const store = path.join(dir, "store.db");
  return fileSize(`${store}-wal`) > 0 ? [store, `${store}-wal`] : [store];
}

/**
 * Cursor chats started in `folder`, newest first. Cursor's helper agents (meta `subagentInfo`) are not sessions.
 * The meta only has `createdAt`, so `lastAt` is the newest mtime of `store.db` and its non-empty `-wal`.
 */
export function cursorSessions(cursorChats: string, folder: string): Session[] {
  const sessions: Session[] = [];
  for (const dir of cursorChatDirs(cursorChats, folder)) {
    // File times first: they must not see anything this read does.
    const written = newestMtime(cursorStoreFiles(dir));
    const meta = readCursorMeta(path.join(dir, "store.db"));
    if (!meta || meta.subagentInfo) continue;
    const at = written ?? (meta.createdAt ? new Date(meta.createdAt) : null);
    if (!at) continue;
    sessions.push({ id: path.basename(dir), title: shorten(meta.name || "(untitled)"), lastAt: at.toISOString() });
  }
  return sessions.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

/** Chat count and newest store mtime for `folder`. For ordering only: stores aren't opened. */
export function cursorFolderStats(cursorChats: string, folder: string): FolderStats {
  const dirs = cursorChatDirs(cursorChats, folder);
  return { count: dirs.length, lastUsed: newestMtime(dirs.flatMap(cursorStoreFiles)) };
}

// --- agy (Antigravity CLI) ------------------------------------------------------------------------

interface AgyRow {
  conversation_id: string;
  title: string;
  preview: string;
  last_modified_time: string;
  workspace_uris: string;
  parent_conversation_id: string;
  nesting_depth: number;
}

/** agy's datetime text (`2026-12-01 08:36:43.812732028+00:00`) as a Date; null if it doesn't parse. */
function agyTime(s: unknown): Date | null {
  const m = typeof s === "string" && /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?$/.exec(s.trim());
  if (!m) return null;
  const frac = m[3] ? `.${m[3].slice(0, 3).padEnd(3, "0")}` : "";
  const d = new Date(`${m[1]}T${m[2]}${frac}${m[4] ?? "Z"}`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The folder a conversation started in: its first workspace URI. null if missing or not a `file:` URI. */
function agyFolder(uris: string): string | null {
  try {
    const list = JSON.parse(uris);
    return Array.isArray(list) && typeof list[0] === "string" ? path.resolve(fileURLToPath(list[0])) : null;
  } catch {
    return null;
  }
}

/**
 * agy conversations started in `folder`, newest first, from `conversation_summaries.db` in `agyStore` (read from a
 * copy). Conversations started by another one (subagents, swarm workers) are not sessions; killed ones are, since
 * that is what a closed pane leaves behind. Anything unreadable is no sessions.
 */
export function agySessions(agyStore: string, folder: string): Session[] {
  const rows =
    readStoreCopy(path.join(agyStore, "conversation_summaries.db"), (db) =>
      db
        .query(
          "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries",
        )
        .all() as AgyRow[],
    ) ?? [];
  const want = path.resolve(folder);
  const sessions: Session[] = [];
  for (const r of rows) {
    if (r.parent_conversation_id || Number(r.nesting_depth) > 0) continue;
    if (agyFolder(r.workspace_uris) !== want) continue;
    const at = agyTime(r.last_modified_time);
    if (!at) continue;
    sessions.push({ id: r.conversation_id, title: shorten(r.title || r.preview || "(untitled)"), lastAt: at.toISOString() });
  }
  return sessions.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

/** Conversation count and newest use for `folder`. The store holds every conversation, so this is the same read. */
export function agyFolderStats(agyStore: string, folder: string): FolderStats {
  const sessions = agySessions(agyStore, folder);
  return { count: sessions.length, lastUsed: sessions.length ? new Date(sessions[0].lastAt) : null };
}

// --- grok -----------------------------------------------------------------------------------------

const GROK_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const GROK_MAX_CHAT_FORMAT_VERSION = 1;

function grokReadJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function grokDirNames(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function grokIso(ms: number): string | null {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function grokTimeMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.abs(value) < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value !== "string" || !value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

function grokHostLastAt(meta: Record<string, unknown>, sessionDir: string): string | null {
  if (typeof meta.updatedAtMs === "number") return grokIso(meta.updatedAtMs);
  if (typeof meta.createdAtMs === "number") return grokIso(meta.createdAtMs);
  try {
    const raw = fs.readFileSync(path.join(sessionDir, "grok-last-active-at"), "utf8").trim();
    const t = Date.parse(raw);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  } catch {
    return null;
  }
}

function grokHostSessions(grokHome: string, folder: string): { sessions: Session[]; ids: Set<string> } {
  const want = path.resolve(folder);
  const root = path.join(grokHome, "agent-host", "sessions");
  const sessions: Session[] = [];
  const ids = new Set<string>();
  for (const name of grokDirNames(root)) {
    const sessionDir = path.join(root, name);
    const raw = grokReadJson(path.join(sessionDir, "meta.json"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const meta = raw as Record<string, unknown>;
    const id = meta.sessionId;
    if (typeof id !== "string" || !GROK_UUID.test(id)) continue;
    // Any host id, including archived or skipped rows, blocks the same id from the legacy store.
    ids.add(id);
    if (meta.isArchived === true) continue;
    if (meta.parentSessionId || meta.parent_session_id) continue;
    const kind = meta.sessionKind ?? meta.session_kind;
    if (typeof kind === "string" && kind.includes("subagent")) continue;
    const paths = meta.workspacePaths;
    if (!Array.isArray(paths) || !paths.some((p) => typeof p === "string" && path.resolve(p) === want)) continue;
    const lastAt = grokHostLastAt(meta, sessionDir);
    if (!lastAt) continue;
    const title = typeof meta.title === "string" ? meta.title : "";
    sessions.push({ id, title: shorten(title || "(untitled)"), lastAt });
  }
  return { sessions, ids };
}

function grokLegacyTitle(summary: Record<string, unknown>): string | null {
  for (const field of ["generated_title", "session_summary"] as const) {
    const value = summary[field];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function grokLegacyDiscoverable(summary: Record<string, unknown>): boolean {
  const info = summary.info;
  const id = info && typeof info === "object" && !Array.isArray(info) ? (info as { id?: unknown }).id : undefined;
  if (typeof id !== "string" || !GROK_UUID.test(id)) return false;
  const kind = typeof summary.session_kind === "string" ? summary.session_kind : "";
  const hidden = summary.hidden === undefined ? kind.startsWith("subagent") : Boolean(summary.hidden);
  if (hidden || kind === "headless" || kind.includes("subagent")) return false;
  if (summary.parent_session_id || summary.forked_at != null) return false;
  if (summary.num_messages === 0 && kind !== "fork" && grokLegacyTitle(summary) === null) return false;
  const version = summary.chat_format_version;
  if (version === undefined) return true;
  if (typeof version !== "number" || !Number.isInteger(version) || version > GROK_MAX_CHAT_FORMAT_VERSION) return false;
  return true;
}

function grokLegacyLastAt(summary: Record<string, unknown>, sessionDir: string): string | null {
  for (const field of ["last_active_at", "updated_at"] as const) {
    const ms = grokTimeMs(summary[field]);
    if (ms !== null) return grokIso(ms);
  }
  try {
    return grokIso(fs.statSync(path.join(sessionDir, "updates.jsonl")).mtimeMs);
  } catch {
    return null;
  }
}

function grokLegacySessions(grokHome: string, folder: string): Session[] {
  const want = path.resolve(folder);
  const bucketWant = encodeURIComponent(folder);
  const root = path.join(grokHome, "sessions");
  const sessions: Session[] = [];
  for (const bucket of grokDirNames(root)) {
    const bucketDir = path.join(root, bucket);
    for (const name of grokDirNames(bucketDir)) {
      if (!GROK_UUID.test(name)) continue;
      const sessionDir = path.join(bucketDir, name);
      const raw = grokReadJson(path.join(sessionDir, "summary.json"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const summary = raw as Record<string, unknown>;
      if (!grokLegacyDiscoverable(summary)) continue;
      const info = summary.info as { id?: unknown; cwd?: unknown };
      const id = typeof info.id === "string" ? info.id : name;
      const cwd = typeof info.cwd === "string" ? info.cwd : "";
      const cwdMatch = cwd !== "" && path.resolve(cwd) === want;
      if (!cwdMatch && bucket !== bucketWant) continue;
      const lastAt = grokLegacyLastAt(summary, sessionDir);
      if (!lastAt) continue;
      sessions.push({ id, title: shorten(grokLegacyTitle(summary) || "(untitled)"), lastAt });
    }
  }
  return sessions;
}

/**
 * Grok sessions started in `folder`, newest first. Reads agent-host `meta.json` and the legacy
 * `sessions/` store under `grokHome`. A missing or unreadable store is no sessions. Never writes.
 * The same id in both stores keeps the agent-host row.
 */
export function grokSessions(grokHome: string, folder: string): Session[] {
  try {
    const host = grokHostSessions(grokHome, folder);
    const legacy = grokLegacySessions(grokHome, folder).filter((s) => !host.ids.has(s.id));
    return [...host.sessions, ...legacy].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  } catch {
    return [];
  }
}

/** Session count and newest `lastAt` for `folder`. */
export function grokFolderStats(grokHome: string, folder: string): FolderStats {
  const sessions = grokSessions(grokHome, folder);
  return { count: sessions.length, lastUsed: sessions[0] ? new Date(sessions[0].lastAt) : null };
}

// --- Listings -------------------------------------------------------------------------------------

export type SessionDeps = Pick<Deps, "herdr" | "git" | "root" | "claudeProjects" | "cursorChats" | "agyStore" | "grokHome" | "reg">;

/**
 * A folder with how much the agent has been used there, and the job that owns it, if any. For worktrees `sessions`
 * and `lastUsed` match `listSessions`; for the base folder they're rough (file counts and mtimes).
 */
export interface FolderEntry extends Folder {
  lastUsed: string | null;
  sessions: number;
  job?: { id: string; live: boolean };
}

const READERS: Record<string, { sessions: typeof claudeSessions; stats: typeof claudeFolderStats; root: (d: SessionDeps) => string }> = {
  claude: { sessions: claudeSessions, stats: claudeFolderStats, root: (d) => d.claudeProjects },
  cursor: { sessions: cursorSessions, stats: cursorFolderStats, root: (d) => d.cursorChats },
  agy: { sessions: agySessions, stats: agyFolderStats, root: (d) => d.agyStore },
  grok: { sessions: grokSessions, stats: grokFolderStats, root: (d) => d.grokHome },
};

function reader(a: AgentDef) {
  const r = READERS[a.kind];
  if (!r) throw new OrchError(`can't list sessions for agent kind ${a.kind}`);
  return r;
}

/** The agent's sessions launched in `folder`, newest first, each marked with the live Herdr agent running it, if any. */
export async function listSessions(d: SessionDeps, p: Project, a: AgentDef, folder: string): Promise<Session[]> {
  const r = reader(a);
  const sessions = r.sessions(r.root(d), folder);
  const live = (await d.herdr.listAgents()).filter((x) => x.agent_session?.value);
  if (!live.length) return sessions;
  const labels = new Map((await d.herdr.listWorkspaces()).map((w) => [w.workspace_id, w.label]));
  for (const s of sessions) {
    const x = live.find((x) => x.agent_session!.value === s.id);
    if (x) s.openIn = { agentName: x.name ?? x.pane_id, workspace: labels.get(x.workspace_id) ?? x.workspace_id, tabId: x.tab_id };
  }
  return sessions;
}

/**
 * The project's folders with the agent's session count and last use in each: base first, then worktrees most
 * recently used first, never-used ones last by path. `withSessions` drops worktrees with no sessions (never the base).
 */
export async function listFolderEntries(
  d: SessionDeps,
  p: Project,
  a: AgentDef,
  o: { withSessions: boolean },
): Promise<FolderEntry[]> {
  const r = reader(a);
  const jobWorktrees = openJobs(d.root).flatMap((j) =>
    j.agents.filter((x) => x.worktreePath).map((x) => ({ id: j.id, agentName: x.agentName, path: path.resolve(x.worktreePath!) })),
  );
  const liveNames = jobWorktrees.length ? new Set((await d.herdr.listAgents()).map((x) => x.name)) : new Set<string>();

  const entries = (await listFolders(d.git, p)).map((f): FolderEntry => {
    let stats = r.stats(r.root(d), f.path);
    // A worktree with anything on disk gets its real sessions counted, so `withSessions` never offers a folder with
    // nothing to resume (Cursor helper chats, empty transcripts). The base folder is always offered, so its
    // cheap numbers stay: parsing its whole history would make the listing slow.
    if (!f.base && stats.count > 0) {
      const sessions = r.sessions(r.root(d), f.path);
      stats = { count: sessions.length, lastUsed: sessions.length ? new Date(sessions[0].lastAt) : null };
    }
    const e: FolderEntry = { ...f, lastUsed: stats.lastUsed?.toISOString() ?? null, sessions: stats.count };
    const job = jobWorktrees.find((j) => j.path === f.path);
    if (job) e.job = { id: job.id, live: liveNames.has(job.agentName) };
    return e;
  });
  const [base, ...worktrees] = entries;
  const kept = o.withSessions ? worktrees.filter((f) => f.sessions > 0) : worktrees;
  kept.sort(
    (x, y) =>
      Number(x.lastUsed === null) - Number(y.lastUsed === null) ||
      (y.lastUsed ?? "").localeCompare(x.lastUsed ?? "") ||
      x.path.localeCompare(y.path),
  );
  return [base, ...kept];
}

/** Registered projects, most recently used first (any registered agent, base folder), then by name. */
export function listProjects(d: SessionDeps): Array<{ name: string; path: string; description: string; lastUsed: string | null }> {
  const kinds = [...new Set(d.reg.agents.map((a) => a.kind))].filter((k) => READERS[k]);
  const rows = d.reg.projects.map((p) => {
    const times = kinds.map((k) => READERS[k].stats(READERS[k].root(d), p.path).lastUsed?.getTime() ?? 0);
    const t = Math.max(0, ...times);
    return { name: p.name, path: p.path, description: p.description, lastUsed: t ? new Date(t).toISOString() : null };
  });
  return rows.sort(
    (x, y) =>
      Number(x.lastUsed === null) - Number(y.lastUsed === null) ||
      (y.lastUsed ?? "").localeCompare(x.lastUsed ?? "") ||
      x.name.localeCompare(y.name),
  );
}
