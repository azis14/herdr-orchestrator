import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../orch";
import { OrchError } from "../src/errors";
import { ORCH_ROOT } from "../src/registry";
import { projectSkills, resolveSkill, scanSkills } from "../src/skills";
import { testDeps, testRegistry } from "./fakes";

function addSkill(root: string, dir: string, name: string) {
  const d = path.join(root, dir, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "SKILL.md"), `---\nname: ${name}\n---\n`);
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "orch-skills-"));

describe("skills", () => {
  test("scan dedupes by name and skips missing dirs and non-skills", () => {
    const root = tmp();
    addSkill(root, ".claude/skills", "a");
    addSkill(root, ".agents/skills", "a");
    addSkill(root, ".agents/skills", "b");
    fs.mkdirSync(path.join(root, ".agents/skills/not-a-skill"), { recursive: true });
    const found = scanSkills(root);
    expect(found.map((s) => s.name)).toEqual(["a", "b"]);
    expect(found[0].path).toBe(path.join(root, ".claude/skills/a/SKILL.md"));
  });

  test("scan follows symlinks", () => {
    const root = tmp();
    addSkill(root, ".agents/skills", "x");
    fs.mkdirSync(path.join(root, ".claude/skills"), { recursive: true });
    fs.symlinkSync("../../.agents/skills/x", path.join(root, ".claude/skills/x"));
    expect(scanSkills(root)).toEqual([{ name: "x", path: path.join(root, ".claude/skills/x/SKILL.md") }]);
  });

  test("scan of a dir with no skill dirs is empty", () => {
    expect(scanSkills(tmp())).toEqual([]);
  });

  test("alsoInOrchestrator lists repo skills the orchestrator also has", () => {
    const reg = testRegistry(["shop-api"]);
    const repo = reg.projects[0].path;
    const orch = tmp();
    addSkill(repo, ".claude/skills", "brainstorming");
    addSkill(repo, ".claude/skills", "audit-trail-logging");
    addSkill(orch, ".agents/skills", "brainstorming");
    const ps = projectSkills(reg, "shop-api", orch);
    expect(ps.repoSkills.map((s) => s.name)).toEqual(["audit-trail-logging", "brainstorming"]);
    expect(ps.alsoInOrchestrator).toEqual(["brainstorming"]);
  });

  test("resolve prefers repo, falls back to orchestrator, throws on neither", () => {
    const reg = testRegistry(["shop-api", "shop-ui"]);
    const [api, ui] = reg.projects.map((p) => p.path);
    const orch = tmp();
    addSkill(api, ".claude/skills", "brainstorming");
    addSkill(orch, ".agents/skills", "brainstorming");
    expect(resolveSkill(reg, "shop-api", "brainstorming", orch)).toEqual({
      source: "repo",
      path: path.join(api, ".claude/skills/brainstorming/SKILL.md"),
    });
    expect(resolveSkill(reg, "shop-ui", "brainstorming", orch)).toEqual({
      source: "orchestrator",
      path: path.join(orch, ".agents/skills/brainstorming/SKILL.md"),
    });
    expect(() => resolveSkill(reg, "shop-ui", "nope", orch)).toThrow(OrchError);
    expect(ui).toBeTruthy();
  });

  test("cli skills --resolve prints source and path", async () => {
    const { deps, out } = testDeps();
    addSkill(deps.reg.projects[0].path, ".claude/skills", "brainstorming");
    expect(await main(["skills", "shop-api", "--resolve", "brainstorming"], deps)).toBe(0);
    expect(out.join("\n")).toBe(`repo ${path.join(deps.reg.projects[0].path, ".claude/skills/brainstorming/SKILL.md")}`);
  });

  test("cli skills <project> --json prints the structure", async () => {
    const { deps, out } = testDeps();
    addSkill(deps.reg.projects[0].path, ".agents/skills", "x");
    expect(await main(["skills", "shop-api", "--json"], deps)).toBe(0);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.project).toBe("shop-api");
    expect(parsed.repoSkills[0].name).toBe("x");
  });

  test("grok-cli requires a pane read before the first prompt", () => {
    const skill = fs.readFileSync(path.join(ORCH_ROOT, ".agents/skills/grok-cli/SKILL.md"), "utf8");
    const job = fs.readFileSync(path.join(ORCH_ROOT, ".agents/skills/orchestrate-job/SKILL.md"), "utf8");
    expect(skill).toContain("never send text first");
    expect(skill).toContain("before the first prompt");
    expect(job).toContain("Grok");
    expect(job).toMatch(/trust prompt/i);
  });

  test("orchestrator ships the review skills but no skill named like a command", () => {
    const names = scanSkills(ORCH_ROOT).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["reviewing-mrs", "mr-comments", "mr-fix"]));
    const commands = fs.readdirSync(path.join(ORCH_ROOT, ".claude/commands")).map((f) => f.replace(/\.md$/, ""));
    const clashes = fs.readdirSync(path.join(ORCH_ROOT, ".claude/skills")).filter((s) => commands.includes(s));
    expect(clashes).toEqual([]);
  });

  test("mr-review follows the agent running the command", () => {
    const command = fs.readFileSync(path.join(ORCH_ROOT, ".claude/commands/mr-review.md"), "utf8");
    const skill = fs.readFileSync(path.join(ORCH_ROOT, ".agents/skills/reviewing-mrs/SKILL.md"), "utf8");
    const runner = fs.readFileSync(path.join(ORCH_ROOT, ".claude/agents/mr-review-runner.md"), "utf8");
    expect(command).toContain("[--agent claude|cursor]");
    expect(command).toContain(
      "Without `--agent`, the agent is the one running this command: `cursor` when you are Cursor, `claude` when you are Claude.",
    );
    expect(command).not.toContain("Without `--agent`, the agent is `claude`.");
    expect(command).toContain('subagent_type: "mr-review-runner"');
    expect(command).toContain(
      'When you are Cursor and the review agent is `cursor`, pass `model: "grok-4.7-medium"` on that subagent.',
    );
    expect(command).toContain("When you are Claude and the review agent is `claude`, do not pass `model`.");
    expect(command).toContain("Only when the review agent is the other one, start a background command.");
    expect(command).toContain(
      "cursor-agent --print --output-format stream-json --force --trust --model grok-4.7-medium --workspace <orchestrator root> --add-dir <run dir>",
    );
    expect(command).toContain(
      "claude --print --output-format stream-json --verbose --forward-subagent-text --permission-prompts none --add-dir <run dir>",
    );
    expect(command).toContain("--add-dir <run dir>");
    expect(command).toContain(
      "If starting that subagent fails, or its model is refused, show the error and stop, and don't count this MR as running.",
    );
    expect(command).toContain("With no scratchpad, make it in this checkout:");
    expect(fs.readFileSync(path.join(ORCH_ROOT, ".gitignore"), "utf8")).toContain("/mr-*/");
    expect(command).toContain("Bash(claude --print *)");
    expect(command).toContain('the `result` string of the last JSON object with `"type":"result"`');
    expect(command).toContain("A reply with no status block is `failed`");
    expect(command).toContain("don't count this MR as running");
    expect(command).toContain("`Agent: claude` or `cursor`");
    expect(command).toContain("`Model: grok-4.7-medium` (only when the agent is `cursor`)");
    expect(command).not.toContain("--output-format text");
    expect(command).not.toContain("--stream-partial-output");
    expect(command).not.toContain("--include-partial-messages");
    expect(command).not.toContain("--dangerously-skip-permissions");
    expect(command).not.toContain("bypassPermissions");
    expect(command).not.toContain("herdr tab");
    expect(skill).toContain("omitted here means `claude`");
    expect(skill).toContain("a `--print` process when it is the other one");
    expect(skill).toContain('model: "grok-4.7-medium"');
    expect(skill).not.toContain("default `claude`");
    expect(runner).toContain("grok-4.7-medium");
    expect(runner).toContain("missing means `claude`");
  });

  test("mr-review docs follow the agent running the command", () => {
    const intro = fs.readFileSync(path.join(ORCH_ROOT, ".claude/commands/intro.md"), "utf8");
    const readme = fs.readFileSync(path.join(ORCH_ROOT, "README.md"), "utf8");
    const claudeMd = fs.readFileSync(path.join(ORCH_ROOT, "CLAUDE.md"), "utf8");
    expect(intro).toContain("It runs on the agent you're talking to unless you pass `--agent`.");
    expect(intro).toContain("`--agent cursor` uses Grok 4.7 Medium.");
    expect(intro).not.toContain("It runs on Claude unless you pass `--agent cursor`");
    expect(readme).toContain("`--agent` defaults to the agent you're talking to.");
    expect(readme).toContain("the other agent streams its progress as `stream-json`");
    expect(readme).not.toContain("`--agent` defaults to Claude.");
    expect(claudeMd).toContain("`--agent` defaults to the agent running the command.");
    expect(claudeMd).toContain("`model: grok-4.7-medium` when that agent is Cursor");
    expect(claudeMd).toContain("`--output-format stream-json`");
    expect(claudeMd).toContain("`--forward-subagent-text`");
    expect(claudeMd).not.toContain("`--agent` defaults to Claude");
  });

  test("every subagent_type named in commands, agents and skills has an agent file", () => {
    const files = [
      ...fs.readdirSync(path.join(ORCH_ROOT, ".claude/commands")).map((f) => path.join(".claude/commands", f)),
      ...fs.readdirSync(path.join(ORCH_ROOT, ".claude/agents")).map((f) => path.join(".claude/agents", f)),
      ...fs
        .readdirSync(path.join(ORCH_ROOT, ".agents/skills"))
        .map((d) => path.join(".agents/skills", d, "SKILL.md"))
        .filter((f) => fs.existsSync(path.join(ORCH_ROOT, f))),
    ].filter((f) => f.endsWith(".md"));
    const named = new Set<string>();
    for (const f of files) {
      for (const m of fs.readFileSync(path.join(ORCH_ROOT, f), "utf8").matchAll(/subagent_type:\s*"([a-z0-9-]+)"/g)) {
        if (m[1] !== "general-purpose") named.add(m[1]);
      }
    }
    expect([...named]).toEqual(expect.arrayContaining(["mr-review-runner", "mr-reviewer"]));
    const missing = [...named].filter((n) => !fs.existsSync(path.join(ORCH_ROOT, ".claude/agents", `${n}.md`)));
    expect(missing).toEqual([]);
  });

  test("settings.json allows exactly the review's calls", () => {
    const settings = JSON.parse(fs.readFileSync(path.join(ORCH_ROOT, ".claude/settings.json"), "utf8"));
    expect(new Set(settings.permissions.allow)).toEqual(
      new Set([
        "Bash(bun orch.ts mr show:*)",
        "Bash(bun orch.ts mr threads:*)",
        "Bash(bun orch.ts mr post:*)",
        "Bash(bun orch.ts skills:*)",
        "Bash(bun orch.ts project context:*)",
        "Bash(git -C * show *)",
        "Bash(git -C * ls-tree *)",
        "Bash(git -C * diff *)",
        "Bash(git -C * log *)",
        "Bash(git -C * blame *)",
        "Bash(git -C * worktree add --detach */mr-*/wt *)",
        "Bash(git -C * worktree remove --force */mr-*/wt)",
        "Bash(mktemp -d *)",
        "Edit(**/mr-*/*)",
      ]),
    );
    expect(settings.permissions.allow.length).toBe(14);
  });

  test("settings.json denies the git options that run code or write files", () => {
    const settings = JSON.parse(fs.readFileSync(path.join(ORCH_ROOT, ".claude/settings.json"), "utf8"));
    expect(new Set(settings.permissions.deny)).toEqual(
      new Set([
        "Bash(git -C * -c *)",
        "Bash(git -C * --config-env*)",
        "Bash(git -C * --output*)",
        "Bash(git -C * --ext-diff*)",
      ]),
    );
    expect(settings.permissions.deny.length).toBe(4);
  });

  test("project commands rank a miss with project list --like", () => {
    for (const name of ["open", "bash", "code", "unregister", "clean-wt", "mr-review", "mr-fix"]) {
      const text = fs.readFileSync(path.join(ORCH_ROOT, ".claude/commands", `${name}.md`), "utf8");
      expect(text).toContain("project list --like");
    }
  });

  test("project commands never continue on a unique close name", () => {
    for (const name of ["open", "bash", "code", "unregister", "clean-wt", "mr-review", "mr-fix"]) {
      const text = fs.readFileSync(path.join(ORCH_ROOT, ".claude/commands", `${name}.md`), "utf8");
      expect(text).toContain("Always ask, even when only one name is close; never continue until the user has picked.");
      expect(text).not.toContain("still pick even when only one is close");
      expect(text).not.toContain("Still pick even when only one is close");
      expect(text).not.toContain("Still pick even when only one close name remains");
    }
    const fix = fs.readFileSync(path.join(ORCH_ROOT, ".claude/commands/mr-fix.md"), "utf8");
    expect(fix).toContain("with or without an agent");
    expect(fix).toContain("keep the agent on the re-run");
  });
});
