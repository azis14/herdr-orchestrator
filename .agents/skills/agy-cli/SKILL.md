---
name: agy-cli
description: Use when the orchestrator starts, prompts, reads, or answers an agy (Antigravity CLI) agent in Herdr — opening agy on a project, handing a job agent its task or a skill, reading its output, or handling its trust or permission prompts.
---

# agy agents

How the orchestrator drives an Antigravity CLI (`agy`) agent running in a Herdr pane. Herdr kind: `agy`. The `herdr` skill covers Herdr itself; this skill covers what is specific to agy.

## Start

- **Interactive (the user takes over):** `bun orch.ts open <project> agy`. Opens a new tab in the project's workspace and starts agy with its normal defaults. `--folder F` opens it in one of the project's worktrees, and `--continue` / `--resume <id>` resumes a past conversation there (`bun orch.ts sessions <project> agy --folder F` lists them; agy resumes with `--conversation <id>`). The output names the agent `agy` (or `agy-2` if that name is already live anywhere in Herdr).
- **Job agent:** `bun orch.ts job spawn <job-id> <project> agy [--repo-worktree]`. Job agents launch with `--mode auto`: edits and commands agy judges safe are auto-approved, anything else stops for approval and comes to the user.
- **Startup trust prompt.** In a folder not yet in agy's trusted list (every new worktree), agy shows "Accessing workspace: <folder> … Do you trust the contents of this project?" with `> Yes, I trust this folder` **pre-selected** and `No, exit`, unnumbered (`↑/↓ Navigate · enter Confirm`). `--mode auto` doesn't skip it. Herdr reports it as `blocked`, and `agent start` fails with `agent_not_ready`. Never answer it yourself. Ask the user with AskUserQuestion ("Trust this folder" / "Quit", naming the pane and folder) and send only their pick, as a menu (below): Trust = confirm `> Yes, I trust this folder` is highlighted, then `enter`; Quit = `down`, confirm `> No, exit` is highlighted, then `enter`. Trusting adds the folder to agy's `trustedWorkspaces` for good. `/open` does this for its own agents.
- **After a failed job start,** the job records the agent as `start-failed`, with its pane and worktree. Once the prompt is answered and the agent is up, run `orch job spawn <job-id> <project>` again: it adopts the live agent without creating anything.

## Menus: never send a digit

agy's choice prompts are unnumbered ↑/↓ menus (a `>` before the highlighted option, `↑/↓ Navigate · enter Confirm` below), so `send-keys <n>` does nothing useful. Send menu keys to the **pane** (`herdr agent get <name>` gives `pane_id`): it works even before Herdr knows the agent, as after a failed start. For every menu (the trust prompt, a permission prompt, a choice question):

1. `herdr pane read <pane> --source visible --lines 40` before sending anything.
2. Move with one `herdr pane send-keys <pane> up` or `down` per call.
3. Read the screen again and check that the highlighted (`>`) option is the user's pick. Keys sent back-to-back have landed on the wrong option before.
4. Only then `herdr pane send-keys <pane> enter`.

This is verified for the trust prompt only. On the first real permission prompt, check that it works the same way and correct this section if it doesn't.

## Hand it a task

```bash
herdr agent prompt <name> "<task text>" --wait --timeout 600000
```

- `--wait` returns at the first settled state: `idle`, `done`, or `blocked`. A timeout or `agent_prompt_stalled` doesn't prove the prompt was lost. Read the screen before resending anything.
- **`idle` or `done` is not proof it's waiting for a prompt.** Without Herdr's agy integration, a permission prompt or a question menu can show as `idle`. After every settled state, read `--source visible`. If a menu is on screen, handle it as blocked (below). **Never `herdr agent prompt` while a menu is showing:** the prompt ends with Enter, which would confirm the highlighted option, possibly approving a command without the user.
- **Pointing it at a skill.** Resolve it first: `bun orch.ts skills <project> --resolve <skill>`. agy loads `.agents/skills/*/SKILL.md` natively but has no documented way to invoke one by name, and it never loads `.claude/skills`. So always give the path: "Read and follow the skill at `<path>`", followed by the task.
- **Repo rules.** agy loads `AGENTS.md`, `GEMINI.md` and `.agents/rules/*.md` from its folder up to the repo root. It does **not** read `CLAUDE.md`: in a repo whose rules live in `CLAUDE.md`, start the first prompt with "Read CLAUDE.md first and follow it."
- **Job prompts always end with the stop rules** (below).

## Read state and output

```bash
herdr agent get <name>                                   # working | idle | done | blocked
herdr agent read <name> --source recent-unwrapped --lines 200
```

If a long answer doesn't fit in what `read` recovers, ask agy to write it as Markdown to a temp file and reply with only the path, then read that file. Use this as a fallback only, never in the first prompt.

## When it's blocked

Read the screen (`--source visible`) and tell which it is:

- **A question for the user** (prose, or agy's own choice menu): route it as the `orchestrate-job` skill says. Send a menu answer as described in "Menus".
- **A permission prompt** for a command `--mode auto` didn't consider safe: **never answer it without the user's explicit instruction.** Show them the agent, the project and the exact request, with the prompt's own options, then send exactly their pick as a menu answer.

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

- Herdr doesn't know an agy agent's conversation id unless the user has installed Herdr's integration (`herdr integration install antigravity-cli`). That is the user's choice: mention it if asked, never run it.
- Without it, `orch cleanup` records the newest agy conversation in a job agent's folder when it closes the agent, so `job spawn` resumes it with `--conversation <id>`. It never guesses in a project's base folder, where the user's own agy chats live. So a `--repo-worktree` agy job agent reopens fresh; its conversation stays in agy, and the user can resume it with `/open --resume`.

## Quirks and risk

- **Nothing hard-blocks `git push`** beyond agy's own judgement of what is safe. The stop rules are the guard.
- `Ctrl-C` twice quits agy at its main prompt (`herdr agent send-keys <name> ctrl+c`). Only do this when the user asks.
- agy's state lives in `~/.gemini/antigravity-cli`. The orchestrator only ever reads a copy of its `conversation_summaries.db`. Never edit its settings or trusted list for the user.
- A high context use on a long job is a reason to start a fresh agent for the next stage.
