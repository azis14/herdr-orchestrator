---
name: grok-cli
description: Use when the orchestrator starts, prompts, reads, or answers a Grok (Grok Build) agent in Herdr — opening grok on a project, handing a job agent its task or a skill, reading its output, or handling its trust or permission prompts.
---

# grok agents

How the orchestrator drives a Grok (`grok`) agent running in a Herdr pane. Herdr kind: `grok`. The `herdr` skill covers Herdr itself; this skill covers what is specific to Grok.

## Start

- **Interactive (the user takes over):** `bun orch.ts open <project> grok`. Opens a new tab in the project's workspace and starts grok with its normal defaults. `--folder F` opens it in one of the project's worktrees, and `--continue` / `--resume <id>` resumes a past session there (`bun orch.ts sessions <project> grok --folder F` lists them; grok resumes with `--resume <id>`). The output names the agent `grok` (or `grok-2` if that name is already live anywhere in Herdr).
- **Job agent:** `bun orch.ts job spawn <job-id> <project> grok [--repo-worktree]`. Job agents launch with `--always-approve`. Interactive opens keep grok's usual defaults.
- **Startup trust prompt.** In a folder Grok has not trusted, it shows `Do you trust the contents of this directory?`, the folder path, `Grok Build may run or modify contents in this directory, posing security risks.`, then `Yes, proceed` (`y`) and `No, quit` (`n`). Herdr reports this as `idle` and `agent start` / `job spawn` succeed, so never send text first. Read the pane (`herdr pane read <pane> --source visible --lines 40`) before the first prompt to any Grok agent, job agents included. Never answer it yourself. Ask the user with AskUserQuestion ("Trust this folder" / "Quit", naming the pane and folder) and send only their pick: Trust = `herdr pane send-keys <pane> y`; Quit = `herdr pane send-keys <pane> n`. `/open` does this for its own agents.
- **A successful job spawn can still be sitting on the trust prompt.** Do not treat `started` as ready for a task until the pane read shows Grok's main prompt. If spawn did fail with `start-failed`, the pane and worktree are already recorded: resolve the dialog with the user, then run `orch job spawn <job-id> <project>` again to adopt the live agent.

## Hand it a task

```bash
herdr agent prompt <name> "<task text>" --wait --timeout 600000
```

- Before the first prompt, read the pane (`--source visible`). If Grok's trust dialog is showing, handle it as Start says. Never send text first.
- `--wait` returns at the first settled state: `idle`, `done`, or `blocked`. A timeout or `agent_prompt_stalled` doesn't prove the prompt was lost. Read the screen before resending anything.
- After every settled state, read `--source visible`. If a menu or permission prompt is on screen, handle it as blocked (below). Never `herdr agent prompt` while a prompt is showing.
- **Pointing it at a skill.** Resolve it first: `bun orch.ts skills <project> --resolve <skill>`. Grok loads `.agents/skills` and `.claude/skills`. Prefer the repo copy; otherwise "Read and follow the skill at `<path>`", followed by the task.
- **Repo rules.** Grok reads `CLAUDE.md` and `AGENTS.md`.
- **Job prompts always end with the stop rules** (below).

## Read state and output

```bash
herdr agent get <name>                                   # working | idle | done | blocked
herdr agent read <name> --source recent-unwrapped --lines 200
```

If a long answer doesn't fit in what `read` recovers, ask grok to write it as Markdown to a temp file and reply with only the path, then read that file. Use this as a fallback only, never in the first prompt.

## When it's blocked

Read the screen (`--source visible`) and tell which it is:

- **A question for the user** (prose, or grok's own choice menu): route it as the `orchestrate-job` skill says. If the prompt is an unnumbered menu, use the agy menu procedure: read the pane, one arrow key, read again, then enter. Verify on the first real prompt and correct this skill if it doesn't match.
- **A permission prompt:** **never answer it without the user's explicit instruction.** Show them the agent, the project and the exact request, with the prompt's own options, then send exactly their pick.

## Stop rules for every job prompt

Paste this block verbatim at the end of every task you give a job agent:

```
Stop rules (from the orchestrator):
- Do not git push and do not open merge requests. Stop and say you are ready to push.
- Do not add or change environment variables, feature flags, secrets, runtime settings, operation contracts, permissions, gates, hooks, or anything that writes to live infrastructure. If you need one, stop and ask.
- Follow this repo's own rules (AGENTS.md, CLAUDE.md, rules files) wherever they say more than these.
- When you finish a stage, reply with a short report: what you did, the path of any document you wrote, and any open questions.
```

## Resuming and sessions

- Resume with `--resume <id>`. Herdr reports the session id when the grok integration is installed. Mention `herdr integration install grok` only if asked; never run it.
- Without a Herdr session id, `orch cleanup` records the newest Grok session in a job agent's folder when it closes the agent, so `job spawn` resumes it with `--resume <id>`. It never guesses in a project's base folder, where the user's own Grok chats live.

## Quirks and risk

- **`--always-approve` does not hard-block `git push`** beyond deny rules. The stop rules are the guard.
- Do not edit the user's Grok config, trust list, or permission mode.
- Never write under `~/.grok`. The orchestrator only reads session metadata there.
