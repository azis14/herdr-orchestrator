import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Deps } from "../orch";
import type { ForgeBin, ForgeRunner } from "../src/forge";
import { Herdr, type Runner } from "../src/herdr";
import type { Registry } from "../src/registry";

export type FakeReply = { code?: number; stdout?: unknown; stderr?: unknown };
export type FakeHandler = (args: string[]) => FakeReply;

export interface FakeRunner extends Runner {
  calls: string[][];
}

const text = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));

/** A Runner keyed on the first two args (e.g. "tab create"); throws on unhandled calls. */
export function fakeRunner(handlers: Record<string, FakeHandler>): FakeRunner {
  const calls: string[][] = [];
  const run = (async (args: string[]) => {
    calls.push(args);
    const key = args.slice(0, 2).join(" ");
    const h = handlers[key];
    if (!h) throw new Error(`fakeRunner: unhandled call: ${args.join(" ")}`);
    const r = h(args);
    return { code: r.code ?? 0, stdout: text(r.stdout), stderr: text(r.stderr) };
  }) as FakeRunner;
  run.calls = calls;
  return run;
}

export interface FakeForge extends ForgeRunner {
  calls: { bin: ForgeBin; args: string[]; stdin?: string }[];
}

/**
 * A ForgeRunner keyed on "<METHOD> <path without query>" for `api` calls and on
 * "graphql <first word after query/mutation>" for GraphQL; throws on unhandled calls.
 */
export function fakeForge(handlers: Record<string, (args: string[], stdin?: string) => FakeReply>): FakeForge {
  const calls: FakeForge["calls"] = [];
  const run = (async (bin: ForgeBin, args: string[], stdin?: string) => {
    calls.push({ bin, args, stdin });
    let key: string;
    if (args[1] === "graphql") {
      const query: string = JSON.parse(stdin ?? "{}").query ?? "";
      key = `graphql ${query.match(/\b(?:query|mutation)\b\s*\{?\s*(\w+)/)?.[1] ?? ""}`;
    } else {
      const m = args.indexOf("--method");
      key = `${args[m + 1]} ${args[m + 2].split("?")[0]}`;
    }
    const h = handlers[key];
    if (!h) throw new Error(`fakeForge: unhandled call: ${bin} ${args.join(" ")}`);
    const r = h(args, stdin);
    return { code: r.code ?? 0, stdout: text(r.stdout), stderr: text(r.stderr) };
  }) as FakeForge;
  run.calls = calls;
  return run;
}

/** A registry whose projects point at fresh temp dirs (so getProject's existence check passes). */
export function testRegistry(names: string[] = ["shop-api", "shop-ui"]): Registry {
  return {
    defaultAgent: "claude",
    agents: [
      { name: "claude", kind: "claude", openArgs: [], jobArgs: [], resumeArgs: ["--resume", "{session}"] },
      { name: "cursor", kind: "cursor", openArgs: [], jobArgs: ["--force"], worktreeArgs: ["--trust"], resumeArgs: ["--resume", "{session}"] },
      { name: "omp", kind: "omp", openArgs: [], jobArgs: ["--approval-mode", "yolo"], resumeArgs: ["--resume", "{session}"] },
      { name: "agy", kind: "agy", openArgs: [], jobArgs: ["--mode", "auto"], resumeArgs: ["--conversation", "{session}"] },
      { name: "grok", kind: "grok", openArgs: [], jobArgs: ["--always-approve"], resumeArgs: ["--resume", "{session}"] },
    ],
    projects: names.map((name) => ({
      name,
      path: fs.mkdtempSync(path.join(os.tmpdir(), `orch-${name}-`)),
      description: name,
      context: [],
    })),
  };
}

export const ok = (result: unknown): FakeReply => ({ stdout: { id: "cli:x", result } });

export const ws = (workspace_id: string, label: string, number: number, focused = false) => ({
  workspace_id,
  label,
  number,
  focused,
});

export function testDeps(handlers: Record<string, FakeHandler> = {}, overrides: Partial<Deps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const run = fakeRunner({
    "workspace list": () => ok({ workspaces: [ws("w5", "shop-api", 2)] }),
    "agent list": () => ok({ agents: [] }),
    "tab create": (a) => ok({ tab: { tab_id: `${a[3]}:t9` }, root_pane: { pane_id: `${a[3]}:p9` } }),
    "agent start": () => ok({}),
    ...handlers,
  });
  const deps: Deps = {
    herdr: new Herdr(run),
    reg: testRegistry(),
    root: fs.mkdtempSync(path.join(os.tmpdir(), "orch-root-")),
    git: async () => ({ code: 0, stdout: "", stderr: "" }),
    editor: async () => ({ code: 0, stderr: "" }),
    claudeProjects: fs.mkdtempSync(path.join(os.tmpdir(), "orch-claude-")),
    cursorChats: fs.mkdtempSync(path.join(os.tmpdir(), "orch-cursor-")),
    agyStore: fs.mkdtempSync(path.join(os.tmpdir(), "orch-agy-")),
    grokHome: fs.mkdtempSync(path.join(os.tmpdir(), "orch-grok-")),
    children: async () => [],
    size: async () => 0,
    forge: fakeForge({}),
    readStdin: async () => "",
    which: (bin) => `/usr/bin/${bin}`,
    env: { HERDR_ENV: "1" },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    now: () => new Date(2026, 9, 23),
    ...overrides,
  };
  return { deps, out, err, run };
}

/** Runs real git in `cwd` as a throwaway identity; throws on failure. */
export function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

/** A real repo `shop` with `main` pushed to a bare `origin`, in a temp dir; `add` makes a linked worktree. */
export function gitFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-cleanwt-")));
  const repo = path.join(root, "shop");
  const origin = path.join(root, "origin.git");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  fs.mkdirSync(path.join(repo, "apps", "ui"), { recursive: true });
  fs.writeFileSync(path.join(repo, "apps", "ui", "x.txt"), "x");
  fs.writeFileSync(path.join(repo, "README"), "readme");
  sh(root, "init", "-q", "-b", "main", repo);
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "init");
  sh(repo, "remote", "add", "origin", origin);
  sh(repo, "push", "-q", "origin", "main");
  const add = (name: string, o: { detach?: boolean; lock?: boolean } = {}) => {
    const wt = path.join(root, "shop.worktrees", name);
    if (o.detach) sh(repo, "worktree", "add", "-q", "--detach", wt);
    else sh(repo, "worktree", "add", "-q", ...(o.lock ? ["--lock"] : []), "-b", `feature/${name.replace(/ /g, "-")}`, wt);
    return wt;
  };
  return { root, repo, add };
}

export interface AgyRow {
  id: string;
  title?: string;
  preview?: string;
  /** agy's datetime text, e.g. `2026-12-01 08:36:43.812732028+00:00`. */
  modified: string;
  uris: string[];
  parent?: string;
  depth?: number;
  killed?: boolean;
}

/** `<root>/conversation_summaries.db` with agy's real `conversation_summaries` schema and these rows. */
export function makeAgyStore(root: string, rows: AgyRow[], o: { wal?: boolean } = {}): string {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, "conversation_summaries.db");
  const db = new Database(file);
  if (o.wal) db.run("PRAGMA journal_mode=WAL");
  db.run(
    "CREATE TABLE IF NOT EXISTS `conversation_summaries` (`conversation_id` text,`title` text NOT NULL DEFAULT \"\",`preview` text NOT NULL DEFAULT \"\",`step_count` integer NOT NULL DEFAULT 0,`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,`status` text NOT NULL DEFAULT \"\",`source` text NOT NULL DEFAULT \"\",`project_id` text NOT NULL DEFAULT \"\",`agent_name` text NOT NULL DEFAULT \"\",`parent_conversation_id` text NOT NULL DEFAULT \"\",`nesting_depth` integer NOT NULL DEFAULT 0,`battle_id` text NOT NULL DEFAULT \"\",`winning_conversation_id` text NOT NULL DEFAULT \"\",`not_fully_idle` numeric NOT NULL DEFAULT false,`killed` numeric NOT NULL DEFAULT false,`last_user_input_time` datetime NOT NULL,`last_user_input_step_index` integer NOT NULL DEFAULT -1,`app_data_dir` text NOT NULL DEFAULT \"\",`raw_summary` blob,`group_id` text NOT NULL DEFAULT \"\",PRIMARY KEY (`conversation_id`))",
  );
  for (const r of rows) {
    db.run(
      "INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, killed, last_user_input_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [r.id, r.title ?? "", r.preview ?? "", r.modified, JSON.stringify(r.uris), r.parent ?? "", r.depth ?? 0, r.killed ? 1 : 0, r.modified],
    );
  }
  db.close();
  return file;
}
