<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/MidbrainAI/midbrain-memory-mcp/main/assets/midbrain-logo-light-text.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/MidbrainAI/midbrain-memory-mcp/main/assets/midbrain-logo-dark-text.svg">
    <img alt="MidBrain" src="https://raw.githubusercontent.com/MidbrainAI/midbrain-memory-mcp/main/assets/midbrain-logo-dark-text.svg" width="280">
  </picture>
</p>

# MidBrain Memory MCP

**Your agents remember what you worked on, across sessions and tools.**
MidBrain is an MCP server with automatic capture: it saves your prompts and your
agents' replies as you work, any agent using the same memory can search them
later, and captured memory can consolidate into procedural knowledge over time.

Works with [OpenCode](https://opencode.ai),
[Claude Code](https://docs.anthropic.com/en/docs/claude-code),
[OpenAI Codex](https://developers.openai.com/codex),
[Cursor](https://cursor.com),
[Hermes Agent](https://github.com/NousResearch/hermes-agent),
[OpenClaw](https://github.com/openclaw/openclaw), and
[Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent), plus
[NanoClaw](https://nanoclaw.dev) via the bundled `/add-midbrain` skill.

[![npm version](https://img.shields.io/npm/v/midbrain-memory-mcp.svg?style=flat-square)](https://www.npmjs.com/package/midbrain-memory-mcp)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-brightgreen?style=flat-square)](#prerequisites)

## Contents

- [Prerequisites](#prerequisites)
- [Quick Start](#quick-start)
- [How It Works](#how-it-works)
- [Memory Setup](#memory-setup)
- [Troubleshooting](#troubleshooting)
- [Stop Capture or Remove MidBrain](#stop-capture-or-remove-midbrain)

Reference:

- [Client Notes](#client-notes)
- [Capture and Context](#capture-and-context)
- [Configuration Reference](#configuration-reference)
- [Auto-Update](#auto-update)
- [Memory-First Agent Rules](#memory-first-agent-rules)
- [API Reference](#api-reference)
- [Development](#development)

---

## Prerequisites

- Node >= 20
- [OpenCode](https://opencode.ai), [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [OpenAI Codex](https://developers.openai.com/codex), [Cursor](https://cursor.com), [Hermes Agent](https://github.com/NousResearch/hermes-agent), [OpenClaw](https://github.com/openclaw/openclaw), [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent), and/or [NanoClaw](https://nanoclaw.dev)
- A MidBrain account ([memory.midbrain.ai](https://memory.midbrain.ai))

---

## Quick Start

### 1. Sign in

Sign up or sign in at [memory.midbrain.ai](https://memory.midbrain.ai).

### 2. Install

```bash
npx midbrain-memory-mcp install
```

The installer detects OpenCode, Claude Code, Codex, Cursor, Hermes Agent,
OpenClaw, Prime Agent, and/or NanoClaw on your
machine, opens browser-based authentication, creates or selects a memory agent,
writes key files (chmod 600), patches MCP configs, copies hook/plugin/skill
files, and synchronizes the managed MidBrain rules block across every detected
client's global instruction surface. Project setup also updates the active
project surfaces. One command, done.

If browser authentication is unavailable, use the manual fallback and paste an
existing API key when prompted:

```sh
npx midbrain-memory-mcp install --no-login
```

### 3. Restart and verify

Restart OpenCode, Claude Code, Codex, or Cursor, restart the OpenClaw
gateway, or start a new Prime Agent session. The `memory_search` tool should be
available (OpenClaw names it `midbrain-memory__memory_search`; Prime Agent
calls it from its Python REPL). Send a few messages, then search; your
messages should appear.

Codex asks you to review the MidBrain hooks in **Settings > Hooks** on desktop
or `/hooks` in the CLI. In Hermes, open an interactive `hermes chat` to review
the two MidBrain commands shown by the installer. In Claude Code, `/hooks`
shows the registered commands. For NanoClaw, run `/add-midbrain` (see
[NanoClaw](#nanoclaw)). Cursor headless runs (`agent -p`) are stored when the
session ends.

```sh
# Quick version check (optional)
npx -y midbrain-memory-mcp@latest --version
```

---

## How It Works

```
Claude Code / Codex / Cursor / OpenCode / Hermes / OpenClaw / Prime Agent / NanoClaw
  |
  |-- MCP stdio ------> index.js ----------> memory.midbrain.ai
  |                     (search, browse)     /api/v1/memories/...
  |
  |-- capture --------> hooks, plugin, or -> memory.midbrain.ai
                        log watcher          /api/v1/memories/episodic
```

[docs/clients.md](docs/clients.md) lists what each client gets (search,
capture, persona and profile, repair) and the gaps that are still open.

**Search**: The LLM calls `memory_search` via MCP. The server queries the
API and returns scored results as formatted text.

**Capture**: Each client's hooks or plugin (for Prime Agent, a session-log
watcher) send your prompts, the agent's replies and, for some clients, short
tool-call summaries to the episodic endpoint. See
[Capture and Context](#capture-and-context) for what each client captures and
how the persona and profile are added.

**Project Setup**: The LLM calls `memory_setup_project` via MCP to scope memory
to a specific project, synchronize detected-client global and project rules,
then tells the user to restart.

### MCP Tools

| Tool | Purpose |
|---|---|
| `capture_status` | Check local capture configuration and approval without contacting the memory API |
| `memory_search` | Semantic search across all memories |
| `grep` | Exact pattern matching across semantic and episodic memories, with optional type filtering |
| `get_episodic_memories_by_date` | Conversation history by date range |
| `list_files` | Browse semantic memory documents |
| `read_file` | Read a semantic memory document by line range |
| `check_session_status` | Check for recent activity from other clients/sessions |
| `memory_diagnostics` | Diagnose authentication and fail-open capture health |
| `memory_setup_project` | Configure project memory and detected-client rules |
| `list_agents` | List agents owned by the account (needs user API key) |
| `create_agent` | Create an agent + mint its key, cataloged locally (explicit request) |
| `set_agent` | Point a project at an agent by writing its project `.midbrain-key` |
| `set_user_api_key` | Store/reroll the account-level user API key |

At startup MidBrain checks capture and logs any block. Its first-turn instructions
ask the assistant to call `capture_status` and report a problem in chat, even if
the message needs no memory lookup. Codex and Hermes checks include hook approval.
Other clients expose local hook, plugin, or skill configuration. Which startup
messages appear in the UI depends on the client.

When a supported client’s capture is disabled, missing, unapproved, or cannot be
checked, MidBrain stops search, grep, and conversation recall before contacting the
memory API. It checks again on the next request, so fixing the capture setup
restores recall without rerunning the installer when the host applies the change
live. A configured status reports what the local check can see. It does not
confirm that a specific turn was saved. Custom MCP clients outside the supported
installers can use MidBrain as a search-only connection.

`memory_diagnostics` reports capture status, the package/client identity, effective API host
and its scope/source, credential scope and source category, credential
shadowing, an optional live MCP auth probe, pending capture-cache counts for
the current and other bindings, safe cache/log locations, and next steps. Pass
`probe: false` when a network request is not appropriate. Capture remains
fail-open: it never blocks the client. A failed upload is cached and sent the
next time a MidBrain MCP server starts; a capture with no usable key is logged
and not stored (NanoClaw keeps the prompt for later).

The diagnostics response is safe to paste into an issue. It never includes
credential contents, hashes, fingerprints, or last-four fragments, and it
does not read or quote cache or log contents. Paths under the user's home are
rendered with `~/`; cache-binding hashes are not printed.

---

## Memory Setup

MidBrain supports two useful memory scopes:

- **Global memory** is the default. It is good for your general working context:
  preferences, common workflows, recurring collaborators, and things you want
  available across clients and projects.
- **Per-project memory** is an override for one repository or workspace. It is
  good when a project needs its own isolated history, decisions, terminology,
  or security boundary.

Most people start with global setup. That gives OpenCode, Claude Code, Codex,
and other configured clients one shared memory agent for day-to-day work.

Use per-project setup when the project itself should have a separate memory
agent. For example, you might use your global MidBrain key for general coding,
but create a new MidBrain agent/key for a client repo. When that repo has
`<project>/.midbrain/.midbrain-key`, MidBrain uses the project key there and
falls back to your global key everywhere else.

In practice:

- Working in random scratch projects -> global memory is used.
- Working inside `/work/acme-mobile` after project setup -> the Acme project
  memory is used.
- Leaving `/work/acme-mobile` -> your normal global memory is used again.

This lets broad personal context and project-specific context coexist without
mixing every project's conversation history into one memory space.

### Global Memory

Run the normal installer once to configure global memory:

```sh
npx midbrain-memory-mcp install
```

This is the right default for most users. It gives your configured clients one
shared memory agent unless a project overrides it, and keeps their global
MidBrain rules current:

- Codex: `~/.codex/AGENTS.md`
- OpenCode: `~/.config/opencode/AGENTS.md`
- Claude Code: `~/.claude/CLAUDE.md`
- Hermes: active `$HERMES_HOME/SOUL.md` (normally `~/.hermes/SOUL.md`)
- NanoClaw: `container/CLAUDE.md` and every existing
  `groups/<group>/CLAUDE.local.md`
- Cursor: none. Cursor has no file-based global rules location, so global
  rules are not auto-installed; project setup writes the portable `AGENTS.md`
  block, and you can paste it into Cursor Settings -> Rules yourself.
- OpenClaw: the default agent workspace `AGENTS.md` (normally
  `~/.openclaw/workspace/AGENTS.md`), only once OpenClaw has created it.
- Prime Agent: `~/.prime/agent/AGENTS.md` (or `$PRIME_AGENT_CODING_AGENT_DIR`),
  which Prime Agent loads into every session next to the project's `AGENTS.md`.

NanoClaw's composed `groups/<group>/CLAUDE.md` files are generated at spawn
and are never edited directly.

For automation, `--non-interactive` uses one eligible credential only when the
choice is unambiguous. If detected client credentials differ and no global
credential exists, the installer exits without writing anything and tells you
to choose one of two effective paths:

- run the installer interactively and select the credential source;
- pass `--key-source <clientId>` in automation:

```sh
# Select one detected client's resolved credential explicitly
npx midbrain-memory-mcp install --non-interactive --key-source opencode
```

To supply the default agent key during installation, pass it directly:

```sh
npx midbrain-memory-mcp install --non-interactive --default-key "sk-..."
```

This skips key selection and writes the global key. Existing project and
client keys still take precedence. The forms `--default-key=sk-...` and
`default-key=sk-...` are also accepted. If a different global key already exists,
run without `--non-interactive` to confirm replacement (a backup is kept).
Command-line arguments can appear in shell history
and process listings.

Project-scoped credentials are never eligible for global promotion. An existing
global credential is preserved; `--key-source` cannot replace it. Run the
installer interactively to approve a fresh credential replacement, which first
creates a timestamped mode-0600 backup.

### Per-Project Memory

Use this when a repo needs its own isolated memory agent.

#### Option A: CLI (recommended)

```sh
# 1. Place your project API key
mkdir -p .midbrain
echo "your-project-api-key" > .midbrain/.midbrain-key
chmod 600 .midbrain/.midbrain-key

# 2. Run project setup
npx midbrain-memory-mcp install --project /absolute/path/to/project
```

Non-interactive. Resolves the API key from existing files, creates per-client
MCP configs, synchronizes detected-client global rules, writes the active
project instruction surfaces, and outputs JSON to stdout. All progress goes to
stderr.

Project setup never clobbers uncertain instructions. It updates only an exact
current block or a byte-recognized block shipped by an earlier MidBrain
release. Unknown customized or malformed managed blocks are preserved and
reported for manual review. Unsentinelled custom MidBrain prose is also
preserved when a new managed block is appended:

```html
<!-- midbrain-memory-rules:start -->
...
<!-- midbrain-memory-rules:end -->
```

To manage project instruction files yourself, opt out:

```sh
npx midbrain-memory-mcp install --project /absolute/path/to/project --no-rules
```

#### Option B: MCP Tool

> **Warning:** Never paste your API key into a chat prompt. Place the key
> in a file first (step 1 above), then ask the assistant to configure the
> project.

**OpenCode:**
```
Set up midbrain memory for this project
```

**Claude Code / Codex / Cursor** (name the tool if your client lazy-loads tools):
```
Use the memory_setup_project tool to configure this project
```

Restart after setup for the project memory to take effect.

The MCP setup tool configures keys and MCP client files and uses the same
global/project rule synchronization and preservation behavior as CLI setup.

#### Option C: Manual

See [Configuration Reference](#configuration-reference) below for the
full config format. Create the key file, add a project-level MCP config
with `MIDBRAIN_PROJECT_DIR`, and restart.

On Windows, Claude Code, Codex, Cursor, and Hermes capture hooks use stable
Node launchers under `~/.midbrain/bin/*-hook.cjs`. Installation and automatic
repair migrate owned legacy hook commands; clients may request approval of
the changed commands. Existing Windows development hooks require an explicit
`npx midbrain-memory-mcp@latest install --dev` to preserve checkout intent.
POSIX launchers are unchanged.

### Import Earlier Conversations

Live capture starts when MidBrain is installed. Interactive installation now
offers to import earlier conversations for each detected, supported client.
Accepting the offer shows a preview and credit estimate, then asks for confirmation
before uploading. Declining leaves history untouched; non-interactive installs
never prompt or import history.

Use Node 24 LTS for history import on Windows. Older Node releases can reject
regular transcript files because of inconsistent file identity information.

You can also import later with the standalone command (opt-in, preview first):

```sh
npx midbrain-memory-mcp@latest import                       # preview only
npx midbrain-memory-mcp@latest import --since 2026-09-01 --apply
```

Supported sources (`--client` takes the id):

| Client | `--client` | Reads |
|---|---|---|
| Claude Code | `claude` | `~/.claude/projects/*/*.jsonl` (or `CLAUDE_CONFIG_DIR`) |
| Codex | `codex` | `~/.codex/sessions` and `archived_sessions` (or `CODEX_HOME`), including compressed `.jsonl.zst` rollouts (Node 22.15+ or Bun) |
| Prime Agent | `prime-agent` | `~/.prime/agent/sessions/*.jsonl` (or `PRIME_AGENT_SESSION_DIR`, the `sessionDir` setting) and `~/.prime/agent/sessions-archive`; subagent sessions and a fork's copied parent history are skipped |
| OpenClaw | `openclaw` | `~/.openclaw/agents/*/agent/openclaw-agent.sqlite` (or `OPENCLAW_STATE_DIR`, `OPENCLAW_PROFILE`), read-only; cron, hook, plugin and spawned sessions, and heartbeat turns, are skipped. A session on the claude-cli backend is imported once, as the OpenClaw session, while OpenClaw still records its Claude Code session; OpenClaw drops that record on compaction or a backend error, so an earlier Claude Code session of the same conversation is not linked and can be imported (or captured live) on its own. Needs Node 22.15+ (`node:sqlite` and zstd) |
| OpenCode | `opencode` | `~/.local/share/opencode/opencode.db` (or `XDG_DATA_HOME`), a channel build's `opencode-<channel>.db` next to it, and the file `OPENCODE_DB` names; read-only, each session once. Subagent sessions are skipped, and sessions `opencode run` created count as automated (OpenCode marks the whole session, so a run session continued in the TUI counts too; turns `opencode run --session` or `--continue` adds to a TUI session are not marked, so they are imported). Archived sessions are read. Needs Node 22.13+ |
| Hermes Agent | `hermes` | `~/.hermes/state.db` and each `profiles/*/state.db` (or `HERMES_HOME`), read-only; the stored prompt text only, never the context added for the model. A `/steer` typed while Hermes works is added to its prompt. Delegated (subagent) and hidden sessions, and the parent's turns a session continued after compression starts with (its protected head and tail), are skipped; cron, `hermes -z` one-shot, API-server and webhook sessions count as automated. Needs Node 22.13+ |
| Cursor | `cursor` | The desktop app's `globalStorage/state.vscdb` (macOS `~/Library/Application Support/Cursor/User`, Linux `~/.config/Cursor/User`, Windows `%APPDATA%\Cursor\User`), read-only, plus `~/.cursor/projects/*/agent-transcripts` for CLI runs the app does not have. Subagent and never-sent conversations are skipped; background-agent runs and CLI runs from a temp directory count as automated. Transcripts have no per-message times: an entry uses Cursor's `<timestamp>` line when present, else it counts forward from when the chat started. If the desktop store exists but cannot be read, nothing is imported from transcripts either. Needs Node 22.13+ for the desktop store |

- **What is imported:** each prompt you typed and the reply that ended the
  turn, with its original time, labeled `origin: "import"`. Tool calls and
  output, injected context, subagent threads, sessions a program started, and
  sessions written in the last 10 minutes are left out.
- **Preview first.** The preview reads local files and sends MidBrain only
  session ids, to find what it already has. Nothing is uploaded without
  `--apply` and a confirmation (`--yes` skips it).
- **No duplicates.** Turns MidBrain already captured live, and entries an
  earlier import stored, are skipped, so an interrupted import resumes when
  you run the same command again. A session an earlier version imported
  differently (for example, with another reply for a turn) is skipped and
  listed, so no turn ends up with two replies.
- **Keys and credits.** Each turn is stored with the key live capture would
  use for its directory, and uses one MidBrain credit. When credits run out,
  the import stops and says how many entries it stored; add credits and run
  the same command to continue.
- **Secrets.** Text is stored as written, as live capture stores it.
- **Background uploads.** After preview and confirmation, the importer starts
  a detached worker and returns the terminal. Installation combines your
  selected clients into one import. You can close the terminal and use the
  MCP while it runs. `npx midbrain-memory-mcp@latest import --status` shows
  progress and the log path; the log records completion or failure. Only one
  import runs at a time. A failed or stopped import can be resumed by running
  the same command again. Rebooting or killing the worker interrupts it; it
  does not restart automatically. If its lock remains, verify the reported
  PID has exited before removing the lock path shown by the next import.
- **Order and consolidation.** Entries from all selected clients and sessions
  are merged oldest first and uploaded one at a time, with consolidation
  enabled. Equal timestamps retain source order. Each entry is sent once;
  a failure stops uploads (run the same command again to resume). An entry
  MidBrain's firewall blocks is skipped and listed. Request starts are at
  least 125 ms apart. The former `--dream` and `--concurrency` options are
  no longer needed or accepted.

---

## Troubleshooting

### Version check

```sh
npx -y midbrain-memory-mcp@latest --version
```

If it shows an old version, your npx cache is stale:

```sh
npx_cache=$(npm config get cache)/_npx
find "$npx_cache" -type d -name "midbrain-memory-mcp" -exec rm -rf {} + 2>/dev/null
npx -y midbrain-memory-mcp@latest --version
```

### MCP server not connecting

**Symptom:** `memory_search` not available in your session.

**Check:**
```sh
npx -y midbrain-memory-mcp@latest --version   # Does the package resolve?
curl https://memory.midbrain.ai/health         # Is the API reachable?
```

**Common causes:**
- Stale npx cache (see version check above)
- `MIDBRAIN_CLIENT` not set or set to wrong value (`opencode`, `claude`, `codex`, `cursor`, `hermes`, `openclaw`, `prime-agent`, or `nanoclaw`)
- Key file missing or wrong permissions (`chmod 600`)
- Claude Code: MCP entry in `~/.claude/settings.json` instead of `~/.claude.json`

### Memory going to wrong agent

**Cause 1:** Session started before the project key was created. The key is
resolved at init time and cached.

**Fix:** Restart the client after running project setup.

**Cause 2:** The client ran from outside the project root (a scratch
directory, a worktree elsewhere, `~`), so no project key covers that
directory and the capture used the client or global key. Captures from a
subfolder or a git worktree of the project now resolve to the project key;
anything else still falls back.

**Fix:** Run `memory_diagnostics`: `project_root` shows which directory's key
answered, and a `note:` says when a fallback lands in the main agent. Start the
client inside the project, or set `MIDBRAIN_STRICT_PROJECT=1` to withhold such
captures instead of falling back. The hook's capture log has a `SCOPE:` line
for each affected capture.

### Claude Code ignores the setup tool

**Cause:** Lazy tool loading. Name the tool explicitly:
```
Use the memory_setup_project tool to configure this project
```

### Permission denied / empty key file

```sh
chmod 600 /path/to/.midbrain-key   # Fix permissions
# Or remove an empty key file so resolution falls through
```

---

## Stop Capture or Remove MidBrain

There is no uninstall command: remove what the installer wrote. Memories
already stored stay in your MidBrain account.

**Stop capture, keep memory search.** Remove the client's MidBrain hooks and
keep its MCP entry:

| Client | Remove |
|---|---|
| Claude Code | Every hook in `~/.claude/settings.json` that calls `~/.midbrain/bin/claude-hook` (`SessionStart`, `UserPromptSubmit`, `Stop`) |
| Codex | Every hook in `~/.codex/hooks.json` that calls `~/.midbrain/bin/codex-hook` |
| Hermes | The `pre_llm_call` and `post_llm_call` hooks that call `~/.midbrain/bin/hermes-hook` in the active `config.yaml` |
| Cursor | Every hook in `~/.cursor/hooks.json` that calls `~/.midbrain/bin/cursor-hook` |
| OpenClaw | `plugins.load.paths` item and `plugins.entries.midbrain-memory` in `openclaw.json`, then `~/.config/openclaw/midbrain-plugin/` |
| Prime Agent | `~/.prime/agent/skills/midbrain-memory/` (or set `MIDBRAIN_PRIME_CAPTURE=0`), then stop the running watchers (below) |
| NanoClaw | Not supported: see below |
| OpenCode | No separate switch: the plugin does capture, and automatic repair copies it back (see below) |

Remove all of a client's MidBrain hooks at once. Automatic repair leaves a
client with none alone, but re-adds the full set when only some remain.

Prime Agent's change applies only to sessions that start afterwards. A
capture watcher already running keeps reading every session log, new sessions
included, until the Prime Agent process that started it exits, then makes one
last pass. To stop it now, after removing the skill or setting
`MIDBRAIN_PRIME_CAPTURE=0`:

1. Stop the running watchers: `pkill -f "hook prime-agent watch"` (check with
   `pgrep -fl "hook prime-agent watch"`). Stopped this way, a watcher makes no
   last pass.
2. If you used `MIDBRAIN_PRIME_CAPTURE=0`, end every Prime Agent session,
   background sessions included, and start Prime Agent again from a shell where
   the variable is set: a session only reads it when it starts.

NanoClaw has no way to stop capture and keep search. While the group's
`midbrain-memory` MCP entry is in place, the MCP server checks the group's
MidBrain hooks before it starts and does not start if they are missing, so
removing only the hooks also removes the memory tools. To stop NanoClaw
capture, remove MidBrain from the group: the `/add-midbrain` skill's "Removing
MidBrain Memory" section has the steps.

OpenCode has no way to stop capture and keep search. Its plugin files
(`midbrain-memory.ts`, `midbrain-shared.mjs` and `.midbrain-repo-root` in
`~/.config/opencode/plugins/`) are copied back whenever a MidBrain MCP server
starts on this machine, from any client, while one of them remains or the
`midbrain-memory` entry in `~/.config/opencode/opencode.json` (or `.jsonc`) is
enabled. To stop OpenCode capture, first remove that entry or set its
`"enabled"` to `false`, then delete the three files.

**Remove MidBrain.** For each client, also delete its `midbrain-memory` MCP
entry (the files are listed in [MCP Config Examples](#mcp-config-examples);
project setup writes the project-level ones) and the managed rules block,
everything from `<!-- midbrain-memory-rules:start -->` to
`<!-- midbrain-memory-rules:end -->`, in the files listed under
[Global Memory](#global-memory) and in project instruction files. Then delete:

- the hook shims in `~/.midbrain/bin/`;
- keys and settings in `~/.config/midbrain/`, any client key file (such as
  `~/.config/opencode/.midbrain-key`), and each project's `.midbrain/` folder;
- pending captures in `~/.cache/midbrain/` and the logs (see [Logging](#logging)).

Cursor, OpenClaw and Prime Agent have their own removal steps in
[Client Notes](#client-notes).

---

## Client Notes

Setup details, what is captured, limitations, and troubleshooting for Cursor,
OpenClaw, Prime Agent, and NanoClaw. The MCP configuration the installer writes
for each client is in [MCP Config Examples](#mcp-config-examples); NanoClaw is
set up through its skill, below. [docs/clients.md](docs/clients.md) compares
what each client gets.

### Cursor

Cursor support covers memory search through MCP and episodic capture through
Cursor's agent hooks. Setup:

```sh
npx midbrain-memory-mcp install                                  # global
npx midbrain-memory-mcp install --project /absolute/path/to/repo # per-project
```

The installer detects Cursor by `~/.cursor/` and then:

- merges a `midbrain-memory` entry into `~/.cursor/mcp.json` `mcpServers`
  (project setup: `<project>/.cursor/mcp.json` with `MIDBRAIN_PROJECT_DIR`);
- merges four hooks into `~/.cursor/hooks.json` that call the stable
  `~/.midbrain/bin/cursor-hook` shim (10-second timeout each) and prints what
  each event captures so you can match it to the entries in Cursor's Hooks
  settings;
- backs up each file to `<file>.bak` before it changes it. Your other MCP
  servers, hooks, and settings are kept in place and in order. Re-running the
  installer is idempotent. If either file is not valid JSON, or has an
  unexpected shape, the installer changes neither file and reports an error.

Supported Cursor surfaces:

| Surface | Memory search (MCP) | Capture (hooks) |
|---|---|---|
| Cursor desktop app | Yes | Yes |
| Cursor CLI, interactive (`agent`) | Yes | Yes (validated 2026-09-25) |
| Cursor CLI, headless (`agent -p`) | Yes, with `--approve-mcps --trust --force` so MCP tools run without a prompt | Yes, at session end from the session transcript (validated 2026-10-09, `cursor-agent` 2026.10.01) |

What is captured:

| Cursor hook | Shim role | Captured |
|---|---|---|
| `beforeSubmitPrompt` | `user` | The prompt text. Always answers `{"continue": true}` at once and stores the prompt in a background process, so capture never blocks a prompt. |
| `postToolUse` | `tool` | One redacted tool event, buffered for the current generation (no API call). |
| `afterAgentResponse` | `assistant` | The final response text, plus one bounded tool activity summary when tools ran. |
| `sessionEnd` | `session-end` | Headless runs only. `agent -p` does not fire `beforeSubmitPrompt` or `afterAgentResponse`, so when neither ran during the session, the hook reads the last turn of Cursor's session transcript (`transcript_path`) and stores the prompt, the final response text, and the tool summary in a background process, under the same 20-second limit as prompt capture. Sessions where those hooks ran (desktop app, interactive CLI) are skipped, so nothing is stored twice. |

Each capture sends `client: "cursor"`, `session_id` from Cursor's
`conversation_id`, and `cwd` from the first `workspace_roots` entry. Cursor's
`user_email` and every other unmapped field are never sent to the API.
Capture is fail-open: a missing key, an API error, a timeout, or a crash never
blocks Cursor, and a failed store goes to the offline cache that drains at the
next server start. Tool capture uses `postToolUse`, the direct equivalent of
Codex `PostToolUse`, because it covers every agent tool (shell, MCP, file
edits) with one event and one summary format.

Limitations:

- Global rules are not auto-installed. Cursor reads project `AGENTS.md`, which
  project setup writes. For all projects, paste the portable block from
  [Memory-First Agent Rules](#memory-first-agent-rules) into Cursor Settings ->
  Rules.
- Capture hooks are global only; project setup does not write
  `<project>/.cursor/hooks.json`, which would capture every turn twice.
- Cursor's Third-Party Imports setting (on by default) also runs the Claude
  Code hooks in `~/.claude/settings.json`. When the MidBrain Cursor hooks are
  installed, the MidBrain Claude Code hooks skip those Cursor runs, so each
  turn is stored once, as `client: "cursor"`. Without the Cursor hooks, the
  Claude Code hook still stores Cursor prompts.
- Assistant capture stores the final response text only. MidBrain does not
  capture Cursor reasoning, so there is no reasoning/commentary summary.
- Tool events run after the last `afterAgentResponse` of a generation are not
  summarized; stale buffers are removed after 24 hours.
- Headless capture depends on Cursor writing the session transcript. If
  transcripts are disabled (`transcript_path` is null), a headless run is not
  captured. Headless capture stores at session end, not per turn, and reads
  only the final 4 MiB of a transcript under `~/.cursor/projects`.
- Procedural-knowledge injection is not available: `beforeSubmitPrompt` cannot
  add context. `MIDBRAIN_ENABLE_PK_INJECTION` has no effect for Cursor.
- Persona and profile come from the MidBrain MCP server's instructions, read
  when the server starts (when Cursor loads the window). An edit shows up after
  the server restarts, for example after a window reload. The hooks cannot
  carry them: `beforeSubmitPrompt` cannot add context, and Cursor merges
  `sessionStart` output only after the first prompt has gone to the model.
  MidBrain sends native MCP instructions, including an explicit empty-state
  message when neither field is available. If Cursor still shows old
  instructions, remove and re-add the MidBrain MCP connection and start a new
  chat. The server adds identity only when `MIDBRAIN_CLIENT` is `cursor`, so
  other clients do not get it twice.
- Latency: Cursor holds the prompt until the `beforeSubmitPrompt` hook process
  exits. MidBrain code in that hook returns at once and hands the store to a
  detached background process, which stops after 20 seconds and moves an
  unfinished store to the offline cache. Published installs still pay the
  `npx` package start before MidBrain code runs, on every hook call (about
  4-5 seconds measured); the first run after a cold npm cache is slower while
  `npx` downloads the package. Dev installs (`--dev`) run `node` directly.

Troubleshooting:

- Tools missing: restart Cursor or reload the window, then check that
  `midbrain-memory` is enabled in Cursor's MCP settings.
- Nothing captured: confirm `~/.cursor/hooks.json` lists
  `~/.midbrain/bin/cursor-hook` for the four events, and read
  `midbrain-cursor.log` (see [Logging](#logging)).
- Stale shim after an update: start any MidBrain MCP server; automatic repair
  reinstalls the shim and rewrites only MidBrain-owned hook entries.
- To remove MidBrain from Cursor, delete the `midbrain-memory` entry from
  `mcp.json` and every `cursor-hook` entry from `hooks.json`.

### OpenClaw

OpenClaw support covers memory search through MCP and episodic capture through
a plugin that runs inside the OpenClaw gateway. Setup:

```sh
npx midbrain-memory-mcp install   # global only
```

The installer detects OpenClaw by `~/.openclaw/` (or `OPENCLAW_STATE_DIR`,
`OPENCLAW_HOME`, and `OPENCLAW_PROFILE`, which selects `~/.openclaw-<profile>`;
`OPENCLAW_CONFIG_PATH` points at the config file) and then:

- copies the capture plugin (`index.js`, `openclaw.plugin.json`,
  `package.json`, the bundled `midbrain-shared.mjs`, and a
  `.midbrain-repo-root` version marker) to
  `~/.config/openclaw/midbrain-plugin/`;
- adds `mcp.servers["midbrain-memory"]` to `openclaw.json`;
- adds the plugin directory to `plugins.load.paths` and sets
  `plugins.entries["midbrain-memory"]` to
  `{ enabled: true, hooks: { allowConversationAccess: true } }`. OpenClaw
  requires `allowConversationAccess` before a non-bundled plugin receives
  `agent_end`.

`openclaw.json` is JSON5. The installer writes it in one of three ways:

- Plain JSON or JSONC: a surgical edit that keeps comments, after a backup to
  `openclaw.json.bak`.
- JSON5-only syntax (unquoted keys and so on) with `openclaw` on `PATH`:
  `openclaw config patch --stdin`. OpenClaw validates the change, strips JSON5
  comments, and keeps its own `.bak`.
- JSON5-only syntax without the CLI: parse as JSON5 and rewrite as JSON after a
  backup. Comments are lost.

Re-running the installer with nothing to change reports "unchanged" and writes
nothing. Restart the OpenClaw gateway after the first install so it loads the
plugin; MCP changes reload without a restart.

Supported OpenClaw surfaces:

| Surface | Memory search (MCP) | Capture (plugin) |
|---|---|---|
| Embedded/local agent runs (`openclaw agent --local`) | Yes | Yes (validated 2026-09-29, OpenClaw 2026.9.6) |
| Gateway-served runs (Control UI, chat channels) | Same MCP server | Yes (validated 2026-10-02, OpenClaw 2026.9.6) |

What is captured: the plugin listens on OpenClaw's typed `agent_end` hook.
`agent_end` carries the whole session history, so the plugin stores only the
newest user message and the final assistant text after it, once per session
turn. It skips failed runs, empty histories (incognito), and cron/heartbeat
triggers; it captures runs with trigger `user` or no trigger. `agent_end` gives
the prompt OpenClaw prepared for the model. Before storing it, the plugin
removes three things OpenClaw adds: the time envelope (`[Wed 2026-11-25 17:00
GMT-3] ...`), internal runtime context (complete
`<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>` ... `<<<END_OPENCLAW_INTERNAL_CONTEXT>>>`
blocks; a begin line without an end line is kept with everything after it), and the note about a resumed CLI session whose system prompt or tools
changed. The history import uses the same cleanup. Other added text, such as
text from another plugin, can still be stored.

The same plugin also listens on `before_prompt_build`. On user-triggered runs
it returns the persona and profile as `appendSystemContext`, so OpenClaw
appends them to the system prompt. They are read once per session and reused,
so the system text stays the same for the whole session. It waits at most 5
seconds, a blank field or failed read adds nothing (and is retried next turn),
and setting
`plugins.entries["midbrain-memory"].hooks.allowPromptInjection` to `false`
turns it off.

Each capture sends `client: "openclaw"`, `session_id` from OpenClaw's
`sessionId`, and `cwd` from the agent workspace directory. Capture is
fail-open: the handler waits at most 10 seconds per store, a failed store
goes to the offline cache that drains at the next server start, a store still
in flight when the gateway exits is cached on exit, and the handler never
throws, so it never breaks a turn.

Limitations:

- `install --project` does nothing for OpenClaw; there is no project-level
  config. Rules go only into the default agent workspace `AGENTS.md`
  (`~/.openclaw/workspace/AGENTS.md`, `agents.defaults.workspace`, or
  `OPENCLAW_WORKSPACE_DIR`), and only if OpenClaw already created that file:
  creating it first would stop OpenClaw from writing its own template on first
  run.
- Multi-agent setups with per-agent workspaces get rules only in the default
  workspace.
- Windows with OpenClaw state inside WSL is not handled; run the installer
  inside the distro.
- The read-only MidBrain tools carry the MCP `readOnlyHint` annotation. The
  tools that write keys, configs or agents (`memory_setup_project`,
  `create_agent`, `set_agent`, `set_user_api_key`) do not, so OpenClaw may ask
  for approval before running them.
- OpenClaw marks its plugin SDK as experimental and changes it often. The
  plugin is validated against OpenClaw 2026.9.6.
- Only the prompt and the final reply are captured, not tool calls or
  reasoning.
- Procedural-knowledge injection is not available.
  `MIDBRAIN_ENABLE_PK_INJECTION` has no effect for OpenClaw.

Troubleshooting:

- Tools missing: run `openclaw mcp probe midbrain-memory`. Tools appear as
  `midbrain-memory__memory_search` and so on, behind `tool_search`.
- Nothing captured: run
  `openclaw plugins inspect midbrain-memory --runtime --json`, restart the
  gateway, and read `midbrain-openclaw.log` (see [Logging](#logging)).
- "Conversation hook is blocked": check that
  `plugins.entries.midbrain-memory.hooks.allowConversationAccess` is `true`.
- Stale plugin after an update: start any MidBrain MCP server; automatic repair
  re-copies the plugin files. Restart the gateway to load them.
- To remove MidBrain from OpenClaw, delete the `mcp.servers` entry, the
  `plugins.load.paths` item, and `plugins.entries.midbrain-memory` from
  `openclaw.json`, then delete `~/.config/openclaw/midbrain-plugin/`.

### Prime Agent

[Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) (Prime
Intellect's open-source coding harness, `prime-agent`) gets memory search
through MCP and episodic capture through a MidBrain skill. Setup:

```sh
npx midbrain-memory-mcp install                  # global
npx midbrain-memory-mcp install --project .      # optional per-project entry
```

The installer detects Prime Agent by `~/.prime/agent/` (or
`PRIME_AGENT_CODING_AGENT_DIR`) and then:

- adds `mcpServers["midbrain-memory"]` to `~/.prime/agent/settings.json`
  (see [MCP Config Examples](#mcp-config-examples)), keeping any `enabled`,
  `enabledTools`, `disabledTools`, timeout, or `env` you set on the entry;
- copies the `midbrain-memory` Python skill (`SKILL.md`, `pyproject.toml`,
  `src/midbrain_memory/__init__.py`, and a `.midbrain-repo-root` version
  marker) to `~/.prime/agent/skills/midbrain-memory/`;
- writes the stable `~/.midbrain/bin/prime-agent-hook` shim;
- writes the managed rules block to `~/.prime/agent/AGENTS.md`.

`install --project` writes `<project>/.prime/agent/settings.json` with the
project directory named in the entry. It is optional: the global entry already
uses the session's directory, so a project key in `.midbrain/.midbrain-key` (in
the session's directory or any parent) applies without it.

New sessions pick up the changes; stop running ones (`prime-agent shutdown`)
to load them sooner.

How the model reaches memory: Prime Agent calls MCP tools from its Python
REPL. The skill adds a shortcut, `await midbrain_memory("query")`, that runs
`memory_search`; every tool is also available as
`await mcp.call_tool("midbrain-memory", "<tool>", {...})`. The skill's
`SKILL.md` and the rules block tell the model both forms.

How capture works: Prime Agent has no hooks. It writes each session to an
append-only log (`~/.prime/agent/sessions/<id>.jsonl`, or
`PRIME_AGENT_SESSION_DIR` / the `sessionDir` setting), and it imports every
Python skill into a session's kernel when the kernel starts. The MidBrain
skill's import starts `prime-agent-hook watch` in the background. The watcher
reads the session logs every 2 seconds while the session's process runs, makes
a final pass when it exits, and stores:

- each user prompt, as soon as it is written;
- each final assistant reply (a reply that ends the turn);
- a bounded summary of the turn's tool calls (`ipython`, `bash`, ...), with
  `sk-` keys and bearer tokens redacted.

Each capture sends `client: "prime-agent"`, `session_id` from the log
header, and `cwd` from the session's directory, whose project key is used.
Subagent sessions (`rlm.spawn`) and the parent history a forked session
(`--fork`) starts with are skipped. Capture starts from the install: a session
older than that is read from where the watcher first sees it, so earlier
history is never imported. A per-log cursor and lock under
`~/.cache/midbrain/prime-agent/` keep each turn to one store even when several
sessions run at once; a failed store goes to the offline cache. Set
`MIDBRAIN_PRIME_CAPTURE=0` to turn capture off.

Supported Prime Agent surfaces:

| Surface | Memory search (MCP) | Capture (skill + watcher) |
|---|---|---|
| Headless (`prime-agent -p`) | Yes (validated 2026-10-13, Prime Agent 0.10.0, Claude Sonnet 5.5) | Yes (validated 2026-10-13) |
| Interactive TUI (daemon-backed) | Same MCP server | Yes (validated 2026-10-13: a typed prompt was stored) |
| RPC mode (`--mode rpc`, editor integrations) | Yes (validated 2026-10-13, Claude Sonnet 5.5) | Yes (validated 2026-10-13) |
| Background sessions (`prime-agent send`) | Same MCP server | Yes (validated 2026-10-12) |
| Forked sessions (`--fork`) | Same MCP server | Yes, new turns only (validated 2026-10-12) |

Why capture works this way: the skill import is the only code Prime Agent
runs at every session start. Prime Agent 0.10 removed its extension system
(PrimeIntellect-ai/prime-agent#3189) and has no hooks; its MCP servers start
lazily on the first tool call, so a watcher launched by the MCP server would
miss sessions that never search memory. The watchers read all session logs, so
a session's turns may be stored by another running session's watcher; the
per-log lock keeps each turn to one store, and the next session catches up a
log whose watcher died. When Prime Agent ships lifecycle hooks (discussed in
PrimeIntellect-ai/prime-agent discussions #3200 and #2004), capture should move
to them.

Limitations:

- macOS and Linux only: the MCP entry runs `/bin/sh`. On Windows the installer
  skips Prime Agent.
- The watcher is a separate process, so a capture lands a second or two after
  Prime Agent writes the turn, not inside the turn.
- Persona and profile injection is not available: Prime Agent has no hook that
  adds per-session context.
- Procedural-knowledge injection is not available.

Troubleshooting:

- `No API key found for amazon-bedrock`: Prime Agent has no default model and
  falls back to Bedrock. Pick a model once with `/model` (or pass
  `--provider` and `--model`).
- Tools missing: `prime-agent mcp list` should show `midbrain-memory`; inside a
  session, `await mcp.list_tools("midbrain-memory")` lists the tools.
- Nothing captured: check that `~/.prime/agent/skills/midbrain-memory/` and
  `~/.midbrain/bin/prime-agent-hook` exist, then read
  `midbrain-prime-agent.log` (see [Logging](#logging)). Running
  `npx -y midbrain-memory-mcp@latest hook prime-agent sync` stores anything
  the watcher missed.
- To remove MidBrain from Prime Agent, delete the `midbrain-memory` entry from
  `settings.json` (or run `prime-agent mcp remove midbrain-memory`), then delete
  `~/.prime/agent/skills/midbrain-memory/` and the MidBrain block in
  `~/.prime/agent/AGENTS.md`, and stop the running watchers (see
  [Stop Capture or Remove MidBrain](#stop-capture-or-remove-midbrain)).

### NanoClaw

NanoClaw runs an agent inside Docker containers: Claude Code by default (its
`claude` provider, also used for Ollama), or another provider per group.
`/add-midbrain` sets up capture for the Claude provider. In a group on another
provider (Codex, OpenCode) the memory tools still work, but MidBrain does not
set up capture there (#104). MidBrain integrates via NanoClaw's skill system.
The installer copies a `/add-midbrain` skill that handles group-scoped MCP and
capture setup. It also synchronizes the proactive rules into NanoClaw's shared
`container/CLAUDE.md` and every existing group's writable `CLAUDE.local.md`,
without editing composed `CLAUDE.md` artifacts.

**Install the skill:**

```bash
npx -y midbrain-memory-mcp@latest install
# Detects NanoClaw and copies the skill to .claude/skills/add-midbrain/
```

**Run the skill (from the NanoClaw directory):**

```bash
claude
# Then type: /add-midbrain
```

The skill instructs Claude Code to:
1. Prompt for your MidBrain API key
2. Ask you to choose the target group when multiple agent groups exist
3. Wire the MCP server for that group with `npx -y midbrain-memory-mcp@latest`
4. Directly merge Claude capture hooks into
   `data/v2-sessions/<group-id>/.claude-shared/settings.json`
5. Write canonical shim-form capture hooks —
   `'/home/node/.midbrain/bin/claude-hook' user|assistant` — while the MCP
   server persists its env key to the global key file at server start for
   hook child processes. The shim re-resolves through the published package
   instead of a pinned package-store path. Legacy inline-key
   `midbrain-memory-mcp@latest hook claude user` and
   `midbrain-memory-mcp@latest hook claude assistant` npx entries are migrated
   to the canonical shim form by self-repair (inline prefixes are scrubbed;
   the persisted key file takes over)
6. Preserve existing settings and hooks, redact inline hook keys in output,
   and restart only after approval

After the skill completes, agents have full memory search and automatic
episodic capture. Memory persists server-side across container restarts.
Captures from NanoClaw groups are labeled `nanoclaw` in memory metadata via
the `.claude-shared/.midbrain-capture-client` marker the skill writes.

**Manual setup (alternative):**

```bash
# Wire MCP server (persistent, survives restarts)
bash bin/ncl groups config add-mcp-server \
  --id <agent-group-id> \
  --name midbrain-memory \
  --command npx \
  --args '["-y", "midbrain-memory-mcp@latest"]' \
  --env '{"MIDBRAIN_CLIENT":"claude","MIDBRAIN_API_KEY":""}'

# Restart to apply
bash bin/ncl groups restart --id <agent-group-id> --message "Added midbrain memory"
```

Note: Manual `add-mcp-server` gives MCP tools only (search, browse). Episodic
capture requires the direct `.claude-shared/settings.json` settings merge
performed by the skill. Those hooks call the stable
`~/.midbrain/bin/claude-hook` shim, never
`/pnpm/.../midbrain-memory-mcp@<version>/...` paths, and the MCP server
persists its env `MIDBRAIN_API_KEY` to the global key file at server start so
hook child processes can authenticate without container env passthrough.

---

## Capture and Context

**Capture**: Companion hooks POST conversation events to the episodic
endpoint. OpenCode submits capture without awaiting the API response. Claude
Code and Codex hooks complete capture and any required stdout before their
throttled self-update check; that check may delay hook exit by up to
`UPDATE_FETCH_TIMEOUT_MS`. Capture and update failures are non-fatal. OpenCode
uses a Bun/TS plugin; Claude Code and Codex use standalone Node scripts wired
to their hook systems. Codex captures prompts, assistant messages, plaintext
reasoning summaries when available, and bounded per-turn tool summaries.
Codex assistant capture stores the clean assistant answer separately from one
bounded reasoning/commentary summary, so interim commentary does not create
many standalone memories. Cursor hooks reuse the Codex capture runtime: they
capture prompts, final assistant responses, and bounded per-turn tool
summaries (see [Cursor](#cursor)). OpenClaw uses an in-process gateway
plugin on the `agent_end` hook that stores the prompt and the final reply of
each turn (see [OpenClaw](#openclaw)). Prime Agent has no hooks: a MidBrain
skill that Prime Agent loads into each session's Python kernel starts a
watcher that reads the session log and stores prompts, final replies, and
bounded tool summaries (see [Prime Agent](#prime-agent)).

**Procedural knowledge**: Automatic procedural-knowledge injection is disabled by default
while the experience layer is redesigned. Hooks do not
call `/api/v1/memories/search/procedural` or prepend procedural context unless
`MIDBRAIN_ENABLE_PK_INJECTION=1` is explicitly set in the hook environment.
There is no manual MCP tool for procedural knowledge; agents should use the
normal memory tools for explicit recall.

Over time, captured memory can consolidate into procedural knowledge: the
experience layer that helps agents adapt how they work, not just recall what
happened.

When the legacy opt-in path is enabled, injected PK context is capped at
160 characters per title, 2,000 characters per entry body, and 6,000 characters
total. Marker-like text in PK is escaped, and trusted injected blocks include
`ctx-meta nonce` metadata plus a signature over the PK ids so user-authored
marker examples cannot spoof deduplication or strip prompt text.

**Persona and profile**: MidBrain reads `GET /api/v1/persona` and
`GET /api/v1/profile` and adds them **once per session**, never on every turn,
so they cost their tokens once and keep the client's prompt cache stable:

| Client | Where they go |
|---|---|
| Claude Code (and NanoClaw) | `SessionStart` hook context; Claude Code runs it again after `/clear` and compaction |
| Codex | `SessionStart` hook context |
| OpenCode | the system prompt (`experimental.chat.system.transform`), read once per session |
| OpenClaw | the system prompt (`appendSystemContext`), read once per session |
| Hermes | the first turn of the session (`pre_llm_call` with `is_first_turn`); Hermes keeps it in the session history |
| Cursor | the MidBrain MCP server's instructions, read once when the server starts |

They are not MCP tools, and nothing writes either field. Their length is set
by the API; MidBrain passes them through unchanged. A
blank field or a failed read adds nothing (OpenCode and OpenClaw retry on the
next turn). A change to the persona or profile applies from the next session.
Captured prompts and replies are stored as written.

---

## Configuration Reference

### Environment Variables

| Variable | Purpose | Set by |
|---|---|---|
| `MIDBRAIN_CLIENT` | Which client adapter to use (`opencode`, `claude`, `codex`, `cursor`, `hermes`, `openclaw`, `prime-agent`, or `nanoclaw`) | MCP config `environment`/`env` block (Prime Agent: the entry's `sh -c` script) |
| `MIDBRAIN_PROJECT_DIR` | Project dir for per-project key resolution, used when the client reports no directory | Project-level MCP config |
| `MIDBRAIN_STRICT_PROJECT` | `1` withholds a capture that would fall back from a project directory to a client or global key | User environment (opt-in) |
| `MIDBRAIN_API_KEY` | API key for CI/debug environments | User environment |
| `MIDBRAIN_API_URL` | Highest-priority API-host override for development and compatibility | User process environment |
| `MIDBRAIN_PRIME_CAPTURE` | `0` stops the Prime Agent skill from starting capture | User environment (opt-out) |
| `MIDBRAIN_PRIME_POLL_MS` | How often the Prime Agent capture watcher reads session logs (default 2000) | User environment |

### API Host Resolution

MCP tools and capture runtimes resolve the API host independently from the
same file-based configuration. With no override, both use
`https://memory.midbrain.ai`.

Resolution order:

| # | Scope | Location |
|---|---|---|
| 1 | Environment | `$MIDBRAIN_API_URL` |
| 2 | Project | `<project>/.midbrain/config.json` → `apiUrl` |
| 3 | Client | `~/.config/midbrain/config.json` → `clients.<clientId>.apiUrl` |
| 4 | Global | `~/.config/midbrain/config.json` → `apiUrl` |
| 5 | Default | `https://memory.midbrain.ai` |

Both configuration files are plain JSON. For example:

```json
{
  "apiUrl": "https://memory.example.com",
  "clients": {
    "opencode": {
      "apiUrl": "https://opencode-memory.example.com"
    }
  }
}
```

The project form contains only the top-level field:

```json
{
  "apiUrl": "https://project-memory.example.com"
}
```

API bases must be HTTP(S), may include a path, and must not already end in
`/api/v1`; MidBrain appends its API path. Whitespace and trailing slashes are
normalized. Invalid or corrupt values warn and fall through to the next scope.

For safety, a project `apiUrl` is honored only when the credential also
resolves from that project. Put both the project key and host configuration
under `<project>/.midbrain/`; a cloned repository cannot redirect a
client/global credential to its own host.

`MIDBRAIN_API_URL` is a reserved MCP-entry environment key. On install or
repair, an existing unpinned entry value is migrated to the matching client or
project config file and removed from the rebuilt entry. An existing file value
wins on conflict. A pinned `midbrain-memory-mcp@X.Y.Z` entry is not rebuilt, so
it retains the environment value and the installer tells you to unpin and
rerun installation to migrate it.

Episodic cache identity includes the normalized effective host and credential.
Changing hosts selects a separate pending bucket; MidBrain never flushes,
merges, or deletes entries belonging to another host/key binding.

### API Key Resolution

Keys are stored in files with `chmod 600`. The full resolution chain is
owned by `BaseClient.resolveKey()` in `shared/clients/base.mjs`. All
components: MCP server, OpenCode plugin, Claude Code hooks, and Codex hooks
obtain their key through `MidbrainApi.create(getClient(id), projectDir)`.
Never read key files directly or implement resolution manually.

Resolution order:

| # | Location | Notes |
|---|---|---|
| 1a | `<dir>/.midbrain/.midbrain-key` | Per-project (recommended) |
| 1b | `<dir>/.midbrain-key` | Per-project (flat override) |
| 2 | Client key file (e.g. `~/.config/opencode/.midbrain-key`) | Per-client adapter |
| 3 | `~/.config/midbrain/.midbrain-key` | Global default |
| 4 | `$MIDBRAIN_API_KEY` | Environment variable (CI only) |

`<dir>` is the project directory: the one the client reports, otherwise
`MIDBRAIN_PROJECT_DIR`. Steps 1a and 1b are tried for that
directory and then for each parent directory up to, but not including, your
home directory or the filesystem root, so a hook fired from a subfolder, a
scratch directory under the project, or a git worktree of the project finds
the project key. A linked git worktree also resolves to the main worktree's
root. The home directory is read only when it is the reported directory
itself (a home-as-project setup); the walk never climbs into or above it.

- `EACCES` on any key file is a hard error (not silent fallthrough)
- Empty key files are a hard error naming the file path
- Falling through from the project to a client or global key emits a warning
  to stderr and a `SCOPE:` line in the client's capture log, and
  `memory_diagnostics` reports it under `project_root` and `next_steps`
- `MIDBRAIN_STRICT_PROJECT=1` turns that fallback into an error, so a capture
  that would land in another agent is withheld instead

Agent selection is **`.midbrain-key`-only**: the keystore is never consulted
for the active agent key. A project `.midbrain-key` overrides the global one; a
corrupt keystore that *is* read (for the user key) is a hard error (fail-closed),
never a silent reset.

### Keystore, agents, and the two-file model

There are two kinds of on-disk state:

- **`.midbrain-key`** — the selected agent for a scope. `<project>/.midbrain/.midbrain-key`
  overrides the global `~/.config/midbrain/.midbrain-key`. This is the *only*
  thing that selects which agent memory tools talk to.
- **`.midbrain-keystore.json`** (chmod 600) — a credential + catalog store, **not** a
  selector. It holds the account-level `user_key` and per-agent catalog records
  (`key_provider`, `agent_key`, `alias`; e2ee `client_key`/`inner_keys` reserved
  for a future release).

The account-level **user API key** is global only
(`~/.config/midbrain/.midbrain-keystore.json` or `$MIDBRAIN_USER_API_KEY`) — never
project-scoped. It authenticates the account tools (`list_agents`,
`create_agent`). Reroll it without editing files by running
`midbrain-memory-mcp@latest user-key set` with **no argument** — it prompts on
stderr so the secret stays out of shell history and any assistant transcript.
(Passing the key inline as `user-key set <key>` works for scripts/CI but records
it in shell history.) The `set_user_api_key` MCP tool is also available.

Typical flow: `create_agent` (creates an agent, mints its key, and catalogs both
in the keystore — the raw key is stored at rest under chmod 600 and is never
echoed in tool output) → `set_agent` (writes the chosen agent's key into a
project's `.midbrain-key`, never the global one). This gives each project its
own agent without cross-project interference.

By default the installer writes a single global key at
`~/.config/midbrain/.midbrain-key` and relies on the resolution chain above —
it does **not** duplicate that key into each client's config directory. When two
or more clients are detected, the interactive installer asks whether to share
one key across all of them. Answer no to enter a distinct key per client; those
keys are written to the per-client locations (row 3) and take priority over the
global key. Distinct per-client keys already present on disk are preserved.
Non-interactive installs always use the single shared (global) key.

### MCP Config Examples

**OpenCode**: `~/.config/opencode/opencode.json` (global) or
`<project>/opencode.json` (per-project):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "midbrain-memory": {
      "type": "local",
      "command": ["npx", "-y", "midbrain-memory-mcp@latest"],
      "environment": {
        "MIDBRAIN_CLIENT": "opencode"
      },
      "enabled": true
    }
  }
}
```

**Claude Code**: `~/.claude.json` (global) or `<project>/.mcp.json`
(per-project):

```json
{
  "mcpServers": {
    "midbrain-memory": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "midbrain-memory-mcp@latest"],
      "env": {
        "MIDBRAIN_CLIENT": "claude"
      }
    }
  }
}
```

Claude Code global install also writes `UserPromptSubmit` and `Stop` capture
hooks, plus a `SessionStart` hook that adds the persona and profile once per
session, into `~/.claude/settings.json`. Each hook has a MidBrain status
message for the runtime spinner. The installer explains each event, and
`/hooks` shows the command and settings source. The hooks call a stable local
shim with a 30-second timeout. The `Stop` hook runs asynchronously.

```text
~/.midbrain/bin/claude-hook session
~/.midbrain/bin/claude-hook user
~/.midbrain/bin/claude-hook assistant
```

The shim resolves `npx -y midbrain-memory-mcp@latest hook claude <role>`, so
the hook command in `settings.json` stays stable across package updates, npm
cache cleans, and Node upgrades.

Claude Code also runs `UserPromptSubmit` on messages it delivers itself: a
background task's result, a background subagent's report, a message from
another session or from a subagent's coordinator. The `user` hook saves these
with role `tool` and `memory_metadata.prompt_source` (`task-notification`,
`agent-message`, `cross-session-message` or `coordinator-message`), not as your
prompt: they stay searchable next to Claude's reply but never start
consolidation as your words. The hook input does not say where a prompt came
from, so they are recognized by how they start: one of these tags, or the
sentence Claude Code puts before peer and coordinator messages. A prompt you
type or paste that starts the same way is saved as `tool` too. A scheduled
prompt (`/loop`, a scheduled task) looks typed and is saved as yours.

**Codex**: `~/.codex/config.toml` (global) or
`<project>/.codex/config.toml` (per-project):

```toml
[mcp_servers.midbrain-memory]
command = "npx"
args = ["-y", "midbrain-memory-mcp@latest"]

[mcp_servers.midbrain-memory.env]
MIDBRAIN_CLIENT = "codex"
```

Codex global install also writes `~/.codex/hooks.json` with
`UserPromptSubmit`, `PostToolUse`, and `Stop` capture hooks and a
`SessionStart` hook for the persona and profile. The hook descriptions identify
MidBrain and explain what each hook loads or captures. Review them in desktop
**Settings > Hooks** or CLI `/hooks`. If you reinstall MidBrain over older,
unnamed hooks, Codex may ask you to review them again because the descriptions
change the hook definitions. Project setup writes only `.codex/config.toml`
to avoid duplicate captures from multiple matching hook layers.

Codex hooks call a stable local shim:

```text
~/.midbrain/bin/codex-hook user
~/.midbrain/bin/codex-hook tool
~/.midbrain/bin/codex-hook assistant
```

The shim resolves `midbrain-memory-mcp@latest` internally. This keeps
`~/.codex/hooks.json` stable across package and Node updates, avoiding repeated
Codex hook re-approval for normal updates. The tradeoff is explicit: approving
the shim means you trust MidBrain's auto-updating package command, not one
specific npm cache file.

Codex may invoke `Stop` more than once during a turn. MidBrain buffers
commentary/reasoning-only stops and stores them only when the final assistant
answer appears: one clean assistant answer, one reasoning/commentary summary,
and one separate tool activity summary when tools ran.

For per-project configs, add `"MIDBRAIN_PROJECT_DIR": "/absolute/path/to/project"`
to the JSON environment/env block or `MIDBRAIN_PROJECT_DIR = "/absolute/path/to/project"`
to the Codex TOML env table.

**Hermes Agent**: the active Hermes config (`~/.hermes/config.yaml` by
default, or `$HERMES_HOME/config.yaml`):

```yaml
mcp_servers:
  midbrain-memory:
    command: npx
    args: ["-y", "midbrain-memory-mcp@latest"]
    env:
      MIDBRAIN_CLIENT: hermes
      MIDBRAIN_PROJECT_DIR: "${TERMINAL_CWD}"
hooks:
  pre_llm_call:
    - command: "~/.midbrain/bin/hermes-hook user"
      timeout: 30
  post_llm_call:
    - command: "~/.midbrain/bin/hermes-hook assistant"
      timeout: 30
```

Hermes stores config in YAML and exposes both an `mcp_servers` map (for
`memory_search` and the other tools) and a `hooks` map (for episodic capture).
MidBrain wires the MCP entry for search and adds two shell hooks for capture:
`pre_llm_call` records the user prompt and `post_llm_call` records the
assistant's response. These fire in both the Hermes CLI and gateway.

Hermes hooks call a stable local shim, exactly like Codex:

```text
~/.midbrain/bin/hermes-hook user
~/.midbrain/bin/hermes-hook assistant
```

The shim resolves `midbrain-memory-mcp@latest` internally, keeping the hook
command in `config.yaml` stable across package and Node updates. Hermes shows the
event and command in its first-use prompt. MidBrain prints the exact command and
its purpose during install and documents both entries with YAML comments. Run
interactive `hermes chat` to review the pair before running a gateway or CI.
`hermes hooks list` shows the consent status. Hermes remembers approval for each
`(event, command)` pair. Hermes also supports the operator-controlled global
`hooks_auto_accept` setting and `HERMES_ACCEPT_HOOKS` environment variable for
non-interactive setups.

Project setup writes only the `mcp_servers` entry to the active Hermes config
and uses `${TERMINAL_CWD}` for project key scoping. Capture hooks stay global.
Restart a running gateway after setup so it reloads the MCP configuration. The
YAML editor preserves comments and key order on untouched nodes and fails
closed on unparseable config.

The YAML config is edited through the `yaml` document API, mirroring how the
Codex adapter uses `smol-toml`. The parser is lazily imported and marked
`--external` in the OpenCode plugin bundle so it never bloats the runtime.

**Cursor**: `~/.cursor/mcp.json` (global) or `<project>/.cursor/mcp.json`
(per-project). Other servers already in the file are kept as-is:

```json
{
  "mcpServers": {
    "midbrain-memory": {
      "command": "npx",
      "args": ["-y", "midbrain-memory-mcp@latest"],
      "env": {
        "MIDBRAIN_CLIENT": "cursor"
      }
    }
  }
}
```

Cursor global install also merges capture hooks into `~/.cursor/hooks.json`;
see [Cursor](#cursor) for the events and their limitations.

**OpenClaw**: `~/.openclaw/openclaw.json` (global only; OpenClaw has no
per-project MCP config). The installer adds the MCP server and links and
enables the capture plugin; other keys are kept as-is:

```json
{
  "mcp": {
    "servers": {
      "midbrain-memory": {
        "command": "npx",
        "args": ["-y", "midbrain-memory-mcp@latest"],
        "env": {
          "MIDBRAIN_CLIENT": "openclaw"
        }
      }
    }
  },
  "plugins": {
    "load": {
      "paths": ["/Users/you/.config/openclaw/midbrain-plugin"]
    },
    "entries": {
      "midbrain-memory": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true }
      }
    }
  }
}
```

See [OpenClaw](#openclaw) for how JSON5 configs are written.

**Prime Agent**: `~/.prime/agent/settings.json` (global) or
`<project>/.prime/agent/settings.json` (per-project). Prime Agent gives an MCP
server only `HOME`, `PATH` and `TMPDIR`, and its `env` values can only name
variables the session already has, so the entry sets MidBrain's variables in a
`/bin/sh -c` script. The global entry binds `MIDBRAIN_PROJECT_DIR` to the
server's working directory, which is the session's directory; the project entry
names the project directory. Other servers and settings are kept as-is:

```json
{
  "mcpServers": {
    "midbrain-memory": {
      "type": "stdio",
      "command": "/bin/sh",
      "args": ["-c", "MIDBRAIN_CLIENT=prime-agent MIDBRAIN_PROJECT_DIR=\"$PWD\" exec npx -y midbrain-memory-mcp@latest"],
      "startupTimeoutMs": 60000
    }
  }
}
```

**Important:**
- All paths must be absolute. JSON does not expand `~`.
- OpenCode uses `mcp`. Claude Code, Cursor and Prime Agent use `mcpServers`.
  OpenClaw uses `mcp.servers`. Codex uses `[mcp_servers.<id>]` TOML tables.
  Wrong key = silent failure.
- MCP servers in `~/.claude/settings.json` are silently ignored. Use `~/.claude.json`.

### Logging

Capture hooks and plugins write debug logs to a platform-appropriate
directory (not your home directory):

| Platform | Log directory |
|---|---|
| Linux/other | `$XDG_STATE_HOME/midbrain` or `~/.local/state/midbrain` |
| macOS | `~/Library/Logs/midbrain` |
| Windows | `%LOCALAPPDATA%\midbrain\logs` |

Per-client files: `midbrain-opencode.log`, `midbrain-claude.log`,
`midbrain-codex.log`, `midbrain-hermes.log`, `midbrain-cursor.log`,
`midbrain-openclaw.log`, `midbrain-prime-agent.log`.

- Logs default to the `info` level. Per-request detail (individual REST
  calls, payload sizes) is logged at `debug` and suppressed by default.
- Set `MIDBRAIN_LOG_LEVEL=debug` in the hook/plugin environment for verbose
  output, or `MIDBRAIN_LOG_LEVEL=error` to keep only failures. Valid values:
  `error`, `warn`, `info`, `debug`.
- Logs rotate to `<file>.1` once they exceed 5 MiB (override with
  `MIDBRAIN_LOG_MAX_SIZE`, in bytes). Only one rotated generation is kept.
- Override the log directory entirely with `MIDBRAIN_LOG_DIR`.

---

## Auto-Update

The installer writes `npx -y midbrain-memory-mcp@latest` as the MCP
command. `@latest` re-resolves the newest published version only when npx has
no warm cache for that spec. Once npx has populated its `_npx/<hash>` cache with
a version that satisfies the recorded semver range, it reuses that cached
install and does **not** re-contact the registry — so `@latest` alone freezes at
whatever version was current when the cache was first populated.

To make updates actually propagate, MidBrain self-heals the npx cache: on
startup (and from capture hooks), it uses a best-effort cache to check the npm
registry at most once per 24h when that cache state can be persisted. When the
running version is older than `latest`, it removes its own `_npx/<hash>` cache
directory. The next cold start finds no cache, re-resolves `@latest`, and
installs the newer version. Before deletion, the check parses the
target package metadata and requires the exact `midbrain-memory-mcp` package
name. Startup begins this best-effort work only after the MCP server connects.
Capture hooks finish capture and any required stdout first; hook exit may then
wait up to `UPDATE_FETCH_TIMEOUT_MS` for the throttled registry check. Registry,
cache, and deletion failures are non-fatal.

POSIX paths and normal drive-letter Windows npm caches are supported. Custom
UNC-configured Windows caches may not self-heal; the package check normally
fails closed, leaving the cache untouched.

| Spec form | Behavior |
|---|---|
| `midbrain-memory-mcp@latest` | Self-healing auto-update via cache clear (recommended) |
| `midbrain-memory-mcp@X.Y.Z` | Pinned. You are responsible for bumping |
| `midbrain-memory-mcp` (bare) | Looks auto-updating but is sticky on first resolved version. Avoid |

**Already-stuck clients:** a client running a version *older* than the release
that introduced self-healing cannot self-heal (its code predates the fix). Clear
the npx cache once manually, then it re-resolves `@latest` and stays current
automatically:

```bash
npx clear-npx-cache
# or delete the _npx dir directly:
#   macOS/Linux: rm -rf "$(npm config get cache)/_npx"
#   PowerShell:  Remove-Item -Recurse -Force "$(npm config get cache)\_npx"
```

Manual `_npx` clearing also removes cached installs for other npx tools; each
tool downloads again on its next cold start.

### Automatic Hook & Plugin Repair

When the MCP server starts, it detects whether installed hooks and plugin
files match the canonical stable targets. If they are stale (e.g., legacy
direct script paths, an old npx cache hash, or a missing shim), they are
automatically repaired. No manual `install` needed. This covers:

- **Claude Code:** Rewrites MidBrain hook entries in
  `~/.claude/settings.json` to call the stable
  `~/.midbrain/bin/claude-hook` shim (user hooks you added yourself are
  preserved)
- **Codex:** Installs a stable `~/.midbrain/bin/codex-hook` shim and
  rewrites MidBrain hook entries in `~/.codex/hooks.json` to call that shim
- **Hermes:** Same pattern via `~/.midbrain/bin/hermes-hook`
- **Cursor:** Same pattern via `~/.midbrain/bin/cursor-hook` in
  `~/.cursor/hooks.json`
- **OpenCode:** Re-copies the plugin bundle to `~/.config/opencode/plugins/`
- **OpenClaw:** Re-copies stale capture plugin files to
  `~/.config/openclaw/midbrain-plugin/` (never touches `openclaw.json`); restart
  the gateway to load them
- **Prime Agent:** Re-copies stale skill files to
  `~/.prime/agent/skills/midbrain-memory/` and reinstalls a stale
  `~/.midbrain/bin/prime-agent-hook` shim (never touches `settings.json`); new
  sessions load them

Repair only ever writes canonical, location-independent values (the stable
shims and `npx -y midbrain-memory-mcp@latest`) — never the running
instance's own path. Writes are content-compared: an already-canonical
config is left completely untouched (no mtime churn, so Hermes hook
approvals survive).

Repair is **cross-client by design**: starting MidBrain from any one client
converges every detected client's midbrain-owned state to the same canonical
values. It changes only positively owned MidBrain state — hook commands are
matched by the exact stable-shim path or positively identified legacy forms,
so your own hooks (even near-names like `claude-hook-wrapper` or your own
`capture-user.mjs`) and every other user-owned file are never touched.
Shim freshness checks the actual file, not mere existence: the body must be
canonical (or dev-marked) and executable, and repair restores both without
mtime churn.

Repair is also **context-gated**: a server launched from a temp directory,
a git worktree, or CI skips repair entirely and prints one stderr line
(`[midbrain] self-repair skipped: running from <kind> (<path>); ...`). This
prevents throwaway checkouts from ever writing themselves into your
permanent client configs. npx-cache launches are the canonical install mode
and still self-repair — deliberately, the `_npx` classification outranks the
tmp and CI rules, because a relocated npm cache or a CI job running the
published package is still a canonical launch. Entries, shims, and OpenCode
and OpenClaw plugin copies written by `install --dev` carry dev markers and are never
reverted by automatic repair; run a plain `install` to restore canonical.

The narrowly gated legacy NanoClaw capture-label migration completes before MCP
readiness so the first hook cannot race the marker. All unrelated hook, client,
and update repair remains fire-and-forget after startup. Successful repairs may
still report their normal summary on stderr. If something
goes wrong, the server continues normally; repair failures never crash it.

Codex has an extra trust step: it trusts command hooks by their command
definition. v0.4.2 migrates MidBrain's Codex hooks to the stable shim above, so
you may need to approve MidBrain once in Codex with `/hooks`. After that,
normal MidBrain package updates, npm cache changes, and Homebrew Node updates
should not change the trusted hook command.

Run `npx -y midbrain-memory-mcp@latest --version` to check your resolved
version. The MCP server logs the resolved package version to stderr on startup.

---

## Memory-First Agent Rules

Global install and project setup write rules only to surfaces used by detected
clients, unless `--no-rules` is used:

- Codex and OpenCode use `AGENTS.md`.
- Cursor uses project `AGENTS.md` only; it has no file-based global rules
  location, so paste the portable block below into Cursor Settings -> Rules
  if you want it in every project.
- OpenClaw uses the default agent workspace `AGENTS.md`, global only, and only
  after OpenClaw has created that file. Project setup writes no OpenClaw rules.
- Prime Agent uses `~/.prime/agent/AGENTS.md` globally and reads the project
  `AGENTS.md` too. Project setup writes the Prime Agent variant to `AGENTS.md`
  only when no Codex, OpenCode or Cursor install shares that file; otherwise
  the shared block stays, and Prime Agent's own line comes from its global
  file and skill.
- Claude Code uses `CLAUDE.md`.
- Hermes global and gateway behavior uses the active `SOUL.md`. For project
  rules, Hermes updates an existing `.hermes.md`, then an existing `HERMES.md`;
  otherwise it uses `AGENTS.md`. The installer does not create `.hermes.md`,
  because doing so could shadow portable project rules.
- NanoClaw uses shared `container/CLAUDE.md` plus every existing group's
  writable `CLAUDE.local.md`; it never edits composed group `CLAUDE.md` files.

All variants share the exact behavioral core. Their short loading adapter
differs only where a client may defer MCP tools. Exact known MidBrain blocks
are upgraded; uncertain custom hardening and malformed blocks are preserved for
manual review.

If you manage rules manually, use this portable Codex/OpenCode variant (it also
works for Cursor):

```markdown
<!-- midbrain-memory-rules:start -->
### Tool loading

- Codex/OpenCode: call visible MidBrain tools. If deferred, discover the
  needed function, then call it.

## MidBrain Memory

- On the first user message, call `capture_status`. If capture is blocked or
  unknown, tell the user in your first reply and continue without recall.
  Retry recall after the user fixes capture. This check is local and uses no credits.
  Limit pre-recall actions to tool discovery and this capture check.
- Before substantive work, recall relevant MidBrain context; skip only trivial
  self-contained work or explicit opt-out. Start with contextual
  `memory_search`. Search one target per call. Treat every request ID, name,
  file, and date as a retrieval anchor: copy it verbatim into the query; never
  merge or generalize targets. Never use `check_session_status` as a default
  primer; use it only when the user signals session/client continuity or
  recent-session metadata is itself needed, then perform targeted search/date
  recall.
- Use recovered context. Refine irrelevant or incomplete results before acting
  and recall again only for a new material target.
- Tools: `memory_search(all)` for broad context; episodic search for prior
  conversations/decisions; `get_episodic_memories_by_date` for known periods
  or continuity; semantic search plus `list_files`/`read_file` for stored
  documents; `grep` for exact anchors across semantic and episodic memory.
  MidBrain `list_files`/`read_file` read remote memory, so local-filesystem
  bans do not prohibit them.
- Reliability outranks cost. Start near 10 results; if the target is absent or
  noisy, repeat at the supported maximum (currently 50). Then refine anchors or
  surfaces, paginate, or traverse dates while useful. Ranked misses are not
  absence; recall depth is uncapped. Stop on direct recovery.
- Current/latest claims require the underlying state-changing episode or direct
  current evidence; assistant restatements are insufficient. Current repos,
  configs, and live systems override memory.
- Report only `found`, `maybe found`, or `not found after search`; report
  tool failure separately. Never infer or reconstruct missing memory.
- Never query secrets/large sensitive blobs or create memories.
  `memory_setup_project` requires an explicit setup request.
- Procedural knowledge is not injected automatically unless
  `MIDBRAIN_ENABLE_PK_INJECTION=1`.
<!-- midbrain-memory-rules:end -->
```

### Client-specific tool loading

The behavioral body above is shared by every client. For manual configuration,
replace only its `### Tool loading` section with the matching adapter below.
This matters because Claude Code and NanoClaw may lazy-load MCP functions,
Hermes and OpenClaw use their own deferred-tool sequence, and Prime Agent calls
MCP tools from Python.

**Claude Code**

```markdown
### Tool loading

- Claude: if MidBrain is deferred, `ToolSearch` for the
  needed function—not only the server name—then call it.
  Continue externalized results only with `Read`.
```

**Hermes**

```markdown
### Tool loading

- Hermes: call visible `mcp__midbrain_memory__*` tools. If deferred,
  `tool_search` the needed function, then `tool_describe` and `tool_call`
  it.
```

**NanoClaw**

```markdown
### Tool loading

- NanoClaw: if MidBrain is deferred, `ToolSearch` for the needed function, then
  call it. Continue externalized results only with `Read`.
```

**OpenClaw**

```markdown
### Tool loading

- OpenClaw: MidBrain tools are `midbrain-memory__*`, not the built-in
  `memory_search`. If deferred, `tool_search` the needed function, then
  `tool_describe` and `tool_call` it.
```

**Prime Agent**

```markdown
### Tool loading

- Prime Agent: MidBrain tools run in the Python REPL:
  `await midbrain_memory(query)` searches; other tools use
  `await mcp.call_tool("midbrain-memory", "<tool>", {...})`.
```

Normal installation selects and writes the correct adapter automatically; these
snippets are only for users who maintain instruction files manually.

---

## API Reference

Base URL: `https://memory.midbrain.ai`
Auth: send an `Authorization` header with your local API key, except for
`/health`.

| Method | Endpoint | Params / Body | Returns |
|---|---|---|---|
| GET | `/api/v1/memories/search/semantic` | `?query=...&limit=10` | `[{role, text, score, occurred_at}]` |
| GET | `/api/v1/memories/search/lexical` | `?pattern=...&source=...&limit=50&memory_type=all\|semantic\|episodic` | Mixed semantic and episodic rows with `text`, optional `source`, and `line_number` or `line_start` |
| GET | `/api/v1/memories/episodic` | `?page=1&limit=100&start_date=...&end_date=...` | `{items, total, page, limit}` |
| GET | `/api/v1/memories/semantic/files` | -- | `[{source, chunk_count}]` |
| GET | `/api/v1/memories/semantic/files/{path}` | `?start_line=1&num_lines=200` | `{path, start_line, content}` |
| GET | `/api/v1/memories/search/procedural` | `?query=...&limit=5&min_score=0.5&exclude_ids=...` | `[{id, title, content, source_ids, score}]` |
| POST | `/api/v1/memories/episodic` | `{"text": "...", "role": "user\|assistant", "memory_metadata": {"client": "opencode", "cwd": "~/proj", "session_id": "..."}}` | Created memory |
| GET | `/health` | -- | `{"status": "ok"}` |

`memory_metadata` on POST is optional. Values must be strings. Capture hooks
always tag each memory with the originating client (`opencode`, `claude`,
`nanoclaw`, `codex`, `hermes`, `cursor`, `openclaw`, or `prime-agent`). When the harness provides them, hooks
also add scoping fields: `cwd` (own-home paths use `~/`, other-user home
names are redacted, and non-user system paths remain absolute) and
`session_id` (the harness's own session/conversation id, forwarded verbatim).
Both are omitted when unavailable or blank.

---

## Development

### Setup

```sh
git clone https://github.com/MidbrainAI/midbrain-memory-mcp.git
cd midbrain-memory-mcp
npm run bootstrap   # install deps + git hooks (one-time)
```

### Dev install

To point your MCP clients at your working tree instead of `@latest`,
run the installer directly from the cloned repo with `--dev`:

```sh
node install.mjs --dev                               # interactive
node install.mjs --project /abs/path/to/project --dev  # per-project
```

This writes absolute paths into configs instead of `npx @latest`, marks each
MCP entry with `MIDBRAIN_DEV: "1"`, writes dev-marked hook shim bodies, and
dev-flags the OpenCode and OpenClaw plugin markers (your checkout's plugin
bytes stay pinned). Automatic self-repair recognizes the markers and never reverts a
dev install;
starting a server from a temp clone, worktree, or CI never overwrites them
either (self-repair is skipped there entirely). To return to the canonical
auto-updating setup, run a plain install:

```sh
npx midbrain-memory-mcp install
```

### Commands

| Command | Purpose |
|---|---|
| `npm run bootstrap` | First-time setup: deps + build + git hooks |
| `npm run build:plugin` | Bundle shared/ into dist/midbrain-shared.mjs |
| `npm test` | Full test suite (vitest) |
| `npm run test:watch` | Watch mode |
| `npm run lint` | ESLint |
| `npm run lint:fix` | Auto-fix lint issues |
| `npm run check` | Build + lint + tests + doc-regression checks |

### Pre-commit hook

Every `git commit` runs lint-staged (ESLint, zero warnings) and the full
test suite. Commit is rejected if either fails.

### Architecture

```
index.js                       MCP server (Node 20, plain JS, stdio)
mcp.mjs                        MCP tool definitions (createServer factory)
install.mjs                    Installer CLI + --project mode + auto-repair
shared/
  midbrain-api.mjs             MidbrainApi class: ALL API calls go here
  history-import/              `import` command: readers, plan/dedupe/upload, CLI
  diagnostics.mjs              Secret-free auth/capture report assembly
  logger.mjs                   makeLogger(), logFile(), logDir()
  plugin-entry.mjs             esbuild bundle entry point
  clients/
    utils.mjs                  Shared constants + utilities (deduplication)
    base.mjs                   BaseClient: owns the full key resolution chain
    opencode.mjs               OpenCode adapter (JSONC config, plugin copy)
    claude.mjs                 Claude Code adapter (hooks, .mcp.json)
    codex.mjs                  Codex adapter (TOML config, hooks.json)
    cursor.mjs                 Cursor adapter (mcp.json, hooks.json)
    openclaw.mjs               OpenClaw adapter (JSON5 openclaw.json, plugin copy)
    prime-agent.mjs            Prime Agent adapter (settings.json, skill copy)
    generic.mjs                Fallback adapter
    registry.mjs               getClient(id), detectClients()
plugins/
  opencode/
    midbrain-memory.ts         OpenCode plugin (Bun/TS, episodic capture)
    midbrain-shared.mjs        Dev shim (re-exports from ../../shared/)
  claude-code/                 Claude Code hook scripts (Node 20, episodic capture)
  codex/                       Codex hook scripts (Node 20, episodic capture)
  cursor/                      Cursor hook scripts (Node 20, reuse the Codex runtime)
  openclaw/                    OpenClaw gateway plugin (agent_end capture)
  prime-agent/                 Prime Agent kernel skill + session-log capture watcher
dist/
  midbrain-shared.mjs          Built bundle (all of shared/ in one file)
scripts/                       CI guards (pinned-spec regression)
tests/                         vitest (unit, integration, installer, doc-regression)
```

**The shared client layer is the single source of truth** for key
resolution and API access. Every component, including MCP server tools, the
OpenCode plugin, Claude Code hooks, and Codex hooks, must call
`MidbrainApi.create(getClient(id), projectDir)`. Direct `fs.readFile`
calls for key files or manual env var checks are forbidden.

**Plugin bundling:** The OpenCode plugin imports from `./midbrain-shared.mjs`.
In development, this resolves to a 5-line re-export shim. At install time,
the esbuild bundle (`dist/midbrain-shared.mjs`) is copied in its place.
Only 2 files are ever copied to `~/.config/opencode/plugins/` regardless of
how many modules exist in `shared/`. The OpenClaw plugin uses the same bundle,
copied next to it in `~/.config/openclaw/midbrain-plugin/`.

### Adding a Client

New client support should be added through the shared adapter layer, not by
branching inside MCP tools or hook scripts.

1. **Create an adapter.** Add `shared/clients/<client>.mjs` extending
   `BaseClient`. Implement `id`, `displayName`, `isInstalled()`,
   `resolveClientKey()`, `writeKey()`, `installGlobal()`, `installProject()`,
   and `projectConfigFiles()`.
2. **Register it.** Import and instantiate the adapter in
   `shared/clients/registry.mjs`. The installer and MCP server should continue
   to call `getClient(id)`, `detectClients()`, and `allClients()` rather than
   introducing ad hoc client branches.
3. **Use shared key resolution.** Do not read `.midbrain-key` files directly and
   do not manually fall back through environment variables. Key resolution
   belongs in `BaseClient.resolveKey()`. Runtime code should call
   `MidbrainApi.create(getClient('<client>'), projectDir)`.
4. **Write configs idempotently.** Global install should wire the client MCP
   server and capture hooks/plugins. Project install should write only the
   project-scoped config files needed for `MIDBRAIN_PROJECT_DIR`, preserving
   comments and existing settings when that client's format supports it.
5. **Choose a capture surface.** Use a plugin when the client exposes a runtime
   message hook (OpenCode, OpenClaw). Use hook scripts when the client exposes lifecycle
   hooks (Claude Code, Codex). With neither, read the client's own session log
   (Prime Agent). OpenCode submits capture without awaiting the
   API response. Claude Code and Codex hooks complete capture and any required
   stdout before the throttled self-update check, which may delay hook exit by
   up to `UPDATE_FETCH_TIMEOUT_MS`; capture and update failures remain
   non-fatal.
6. **Package runtime files.** Add any new plugin, hook, or skill directory to
   `package.json#files` if it is not already covered. Verify with
   `npm pack --dry-run`.
7. **Test it.** Add `tests/client-<client>.test.mjs`, installer tests for
   global/project config writes, MCP coexistence tests when setup behavior is
   touched, and hook/plugin runtime tests for stdout safety, key resolution,
   capture, and procedural-knowledge injection.
8. **Document it.** Update the client matrix in
   [docs/clients.md](docs/clients.md), setup notes, troubleshooting, and
   this architecture section. Do not document support until installer wiring,
   runtime capture, tests, and package contents are all present.

### Dependencies

| Package | Purpose |
|---|---|
| `@modelcontextprotocol/sdk` | MCP protocol |
| `jsonc-parser` | JSONC parsing with comment preservation |
| `json5` | Reading OpenClaw `openclaw.json` (JSON5) |
| `smol-toml` | Codex `config.toml` parsing and serialization |
| `yaml` | Hermes `config.yaml` parsing and serialization (comment-preserving) |
| `zod` | Schema validation |

Dev: esbuild (plugin bundler), eslint, vitest, husky, lint-staged, semantic-release.
Not shipped to users.

### Releasing

Run `npm run release:preview` locally to see the next version without publishing.
Merge `main` into `release` to publish. GitHub Actions runs the cross-platform
checks, then semantic-release calculates the next version, updates the package
and changelog, creates an `npm-vX.Y.Z` tag and GitHub release, and publishes to
npm's `latest` channel for npx. See [the release guide](docs/releasing.md) for
one-time setup, commit conventions, branch synchronization, and failure recovery.

## License

MIT
