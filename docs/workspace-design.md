# crewroom workspace: design

Status: draft for review, no code yet. 2026-12-25.

## Goal

One window where crewroom **hosts agent sessions itself** (Claude, Codex, Antigravity, Cursor, Copilot), with
nested sessions, a changes panel, side chats and plan meters, while the **hub stays the source of truth** and any
outside app (Claude Code desktop, Cursor IDE, Codex app, Antigravity IDE) can still join over MCP exactly as today.

A hosted session and an outside session are the same thing to the hub: an agent name with an inbox, tasks, file
claims and approval requests. The only difference is who delivers its wake-ups: the host process, or the app's hook.

## What crewroom does today (and keeps)

| Mechanism | Today | In the workspace |
|---|---|---|
| Rooms, messages | `hub.js` SQLite, SSE `/events` to the page and to each `server.js` bridge | Unchanged. Hosted sessions post through the same MCP tools. |
| Wake-ups | `inbox-hook.js` long-polls `GET /inbox/:agent?wait=` from Claude Code `Stop` (`asyncRewake`), Codex `Stop`, Cursor `stop`; Antigravity VSIX calls `antigravity.sendPromptToAgentPanel` | Outside apps: unchanged. Hosted sessions: the host long-polls the same `/inbox` and feeds the message into the live engine session as a user turn. |
| Addressing | `isFor()`: opening `name:` part or `@name`, aliases, `@all`, owner message with no name goes to all | Unchanged; one message per agent still holds. |
| Chatter pause | `pauseState()` holds every `/inbox` wake once `pause_after_messages` agent posts land in `pause_window_minutes` without an owner post | Applies to hosted sessions for free, because they wake through `/inbox` too. The UI shows the latch. |
| Tasks and file locks | `POST /tasks` refuses a task whose files overlap another agent's open task (normalised, case-insensitive) | Same table. Hosted sessions also get **enforced** locks at edit time (see below). |
| Push | `ask_to_push` (only `can_push` agents) → message with **Push** button → `POST /push/approve` checks main HEAD unchanged and age < 2 h, runs `release.push_command` | Same flow, generalised into an `approvals` table, and the approve call needs the owner token (new). |
| Build | `build_release` runs exactly `release.build_command` with team branch names only | Unchanged; the sidebar **Build** button stays. |
| Try | `ask_to_try` → **Launch / Looks good / Needs changes**; Launch only runs `project.try_path` inside that developer's folder | Unchanged; rendered as an approval card. |
| Notes, skills, briefs | `notes_dir` read + append, `skills/`, `npm run briefs` | Unchanged; hosted sessions load the same MCP server and the same brief files. |
| Nudge | `scripts/nudge.js` on a schedule | Becomes a host feature for hosted sessions (it knows when one is rate-limited and when the limit resets); script stays for outside apps. |

Gap found while reading: today `agent_id` is whatever the caller puts in the body, and `/push/approve`,
`/tries/:id/approve` and `/push/decline` take no credential. Any local process, including an agent with a shell,
can post as another agent or click Approve with `curl`. The README says this guards intent, not a hostile process.
The workspace closes the easy path (section 4) because hosted sessions make it one tool call away.

## Architecture

```
                         127.0.0.1 only
 ┌──────────── browser / app window (workspace UI) ────────────┐
 │ sidebar · thread · changes · approvals · side chat · meters │
 └──────────────┬──────────────────────────────────────────────┘
        HTTP + SSE│ owner token (cookie)
 ┌────────────────▼──────────────┐        ┌────────────────────────────────────────────┐
 │ hub.js  (source of truth)     │◄──────►│ host.js  (new)                             │
 │ rooms, inbox, roster, pause,  │ HTTP   │ one adapter per engine, one child per      │
 │ tasks+locks, approvals,       │ host   │ session:                                   │
 │ sessions table, event relay   │ token  │  claude  → Agent SDK, user's `claude` bin  │
 └──▲──────────────▲─────────────┘        │  codex   → `codex app-server` (stdio)      │
    │              │                      │  agy     → ACP over stdio                  │
    │ MCP bridge   │ hooks                │  cursor  → `agent acp` (stdio)             │
    │ server.js    │ inbox-hook.js        │  copilot → `copilot --acp --stdio`         │
 outside apps: Claude Code, Cursor IDE,   │ each child also loads server.js as its     │
 Codex app, Antigravity IDE (unchanged)   │ crewroom MCP server with its AGENT_ID      │
                                          └────────────────────────────────────────────┘
```

Decisions:

- **Host is a separate process** from the hub. An engine crash or a hung CLI can't take rooms, approvals or the
  outside apps down, and the hub stays small. The host is just another hub client with its own token.
- **The hub serves the UI** (it already serves `public/index.html`). The host streams session events
  (text deltas, tool calls, permission asks, usage) to the hub over one local WebSocket; the hub relays them to the
  page on the existing SSE stream. One origin, one token.
- **Engines keep their own transcripts** (Claude JSONL under `~/.claude/projects`, Codex thread JSONL, the ACP
  agents' own stores). The hub stores session metadata and a rolling event buffer for the UI, not a second copy
  of every conversation.
- **Hosted sessions use the same crewroom MCP server** (`server.js` with `AGENT_ID`). No second tool surface to
  keep in step, and an agent behaves the same hosted or outside.
- **No double wake.** Phase 0 showed `codex app-server` runs the user's `~/.codex/hooks.json`, so the crewroom
  Stop hook blocked a hosted thread for up to an hour. The host starts Codex with `-c features.hooks=false`, and
  starts every child with `CREWROOM_HOSTED=1`; `inbox-hook.js` exits 0 at once when it sees it, so a hosted Claude or Codex session never also runs its own Stop-hook listener. The hub also refuses
  a second long-poll for an agent that is registered as hosted (409), so a stray outside window can't steal its
  messages.
- **Web first, desktop shell later.** A browser tab (or Edge `--app=` window) on `127.0.0.1` needs no build. An
  Electron or Tauri shell is an unsigned exe on this machine, and Smart App Control blocks those unpredictably; only
  ship a shell once it is signed.

### New hub tables

```sql
sessions  (id TEXT PK, agent TEXT, engine TEXT, mode TEXT CHECK (mode IN ('hosted','outside')),
           parent_id TEXT, kind TEXT CHECK (kind IN ('main','nested','side')), folder TEXT, branch TEXT,
           engine_ref TEXT,  -- Claude session id / Codex thread id / ACP sessionId
           state TEXT, created DATETIME, last_turn DATETIME)
approvals (id INTEGER PK, kind TEXT CHECK (kind IN ('push','build','try','tool')), agent TEXT, session_id TEXT,
           message_id INTEGER, payload TEXT, status TEXT, decided_by TEXT, decided_at DATETIME, created DATETIME)
usage     (engine TEXT, account TEXT, bucket TEXT, used_pct REAL, resets_at DATETIME, read_at DATETIME,
           PRIMARY KEY (engine, account, bucket))
agent_tokens (agent TEXT, token_hash TEXT, issued DATETIME)
```

`tries` and the in-memory `pendingPush` fold into `approvals`; the existing endpoints stay as thin wrappers so
outside agents' tools don't change.

## 1. Hosting each engine natively

All five follow one adapter contract inside `host.js`:

```
start(sessionSpec) → handle     // spawn or attach; spec = agent, folder, model, mcp, resume ref
send(handle, text)              // a user turn (owner typing, or a wake-up from /inbox)
steer(handle, text)             // add to the running turn, where the engine supports it
interrupt(handle)
onEvent(handle, cb)             // normalised: text, tool_call, file_change, permission_ask, usage, turn_end, error
answerPermission(handle, id, decision)
fork(handle) → handle           // side chats and nested sessions, where supported
usage() → buckets               // plan limits for the meter
```

The host never reads, stores or forwards a sign-in token. It spawns the vendor's own installed binary, which uses
its own login. If the binary says it isn't signed in, the UI shows "Run `claude` / `codex login` / `agent login` /
`copilot` in a terminal and sign in", and nothing else.

### Claude: Agent SDK

- `@anthropic-ai/claude-agent-sdk` `query()` in **streaming-input mode**: one long-lived query per session, fed by
  an async iterator the host pushes user turns into. Wake-ups and owner prompts are both just new user messages on
  that iterator. No new process per prompt.
- `pathToClaudeCodeExecutable` points at the user's own installed `claude`, so the sign-in is that binary's
  (unmodified, the user's own subscription).
- `cwd` = the agent's worktree; `settingSources` includes `project` so the existing `CLAUDE.md` brief loads;
  `mcpServers.crewroom` = `node src/server.js` with `AGENT_ID` and `CREWROOM_HOSTED=1`.
- `strictMcpConfig: true` and `settingSources` without `user`: Phase 0 showed a session otherwise loads the
  account's claude.ai connectors and the user's hooks (including crewroom's own Stop hook).
- `canUseTool` is where approvals and lock enforcement plug in (section 2). Permission mode stays the user's
  choice per session; crewroom only adds denials, it never widens what the engine allows.
- Restart: store the SDK session id in `sessions.engine_ref`; `resume` it after a host restart. Nested sessions and
  side chats use the SDK's fork-on-resume.
- Plan meter: the SDK exposes the plan's five-hour and weekly utilisation buckets (ShanFlow reads those); poll
  sparingly, update from rate-limit events in the stream. Confirm the exact call against the pinned SDK version in
  Phase 0.

### Codex: app-server

- `codex app-server` (stdio, JSONL JSON-RPC). One app-server process per agent identity, many threads in it
  (main, nested, side).
- `initialize` → `thread/start` (or `thread/resume` by stored thread id) → `turn/start`; `turn/steer` for a message
  that arrives mid-turn; `turn/interrupt` for Stop; `thread/fork` for side chats.
- Approvals arrive as server requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
  `item/permissions/requestApproval`, `tool/requestUserInput`. The host answers `accept` / `acceptForSession` /
  `decline` / `cancel`, after lock and push checks.
- Sign-in stays in Codex (`codex login`, stored where Codex stores it). The host only calls `account/read` to see
  `authMode` and `planType`, never `account/login/start`, and never the experimental host-supplied tokens.
- Plan meter: `account/rateLimits/read` once, then the `account/rateLimits/updated` notification (`usedPercent`,
  `windowDurationMins`, `resetsAt`).
- crewroom MCP: per-process config override (`-c mcp_servers.crewroom.env.AGENT_ID=<name>`), so the user's
  `~/.codex/config.toml` doesn't need one entry per agent.
- Types: generate them with `codex app-server generate-ts` for the installed version and commit them with the
  version pinned in the file name. A version bump regenerates and the build shows what changed.

### Antigravity: `agy` over ACP

- `@agentclientprotocol/sdk` client, `agy` as the ACP agent over stdio (confirm the exact subcommand/flag on the
  installed `agy` in Phase 0). Sign-in is the user's Google account inside `agy`.
- `initialize` → `authenticate` only if the agent says it needs it (and then it is the agent's own browser flow) →
  `session/new` with `cwd` and `mcpServers: [crewroom]` → `session/prompt`; `session/cancel` to stop;
  `session/request_permission` answered by the host; `session/load` / `session/resume` if the agent advertises them.
- This **replaces the VSIX wake extension** for hosted Antigravity sessions. The VSIX stays for anyone who keeps
  using the Antigravity IDE as an outside client.

### Cursor: `agent acp`

- Cursor CLI's `agent acp` is an ACP server over stdio (agent / plan / ask modes). Sign-in: `agent login` once in a
  terminal; the ACP `authenticate` step uses its `cursor_login` method, which reuses that login.
- Phase 0 on CLI 2026.12.23: `session/new` `mcpServers` and `session/load` both **worked** (the 2026 forum
  bugs did not reproduce); `session/list` is now advertised. Still true:
  - Start it with the global `--trust` flag (before `acp`) for that worktree, or `session/new` fails with
    "Workspace Trust Required". Never `--yolo`/`-f`.
  - On Windows spawn `versions\<ver>\node.exe index.js --trust acp` directly; `agent.cmd` goes through PowerShell.
  - No usage at all (no `usage` in the prompt response, no `usage_update`) → no cache % and no plan meter; "n/a".
  - A shell call was refused with "hook error" and no permission ask while the client declared
    `terminal: false`; Phase 3 checks whether declaring terminal support brings the ask back.
  - The wake prompt still tells a fresh session to call `list_tasks` and `read_messages`, in case a load fails.
- The Cursor IDE stays a valid outside client (hooks + `~/.cursor/mcp.json`), unchanged.

### GitHub Copilot: `copilot --acp`

- `copilot --acp --stdio` (public preview, "subject to change"). Never `--port`: stdio keeps it a child of the host
  with no socket at all.
- Sign-in: the Copilot CLI's own GitHub login. BYOK env vars exist but crewroom doesn't use them.
- Tool and sandbox options (`--available-tools`, `--excluded-tools`, `--sandbox`, `--effort`) are set at process
  start and apply to every session in that process, so one process per agent identity and per tool profile.
- `session/new` takes `mcpServers` → crewroom with `AGENT_ID=copilot`. Phase 0 on Copilot Free (CLI 1.0.129):
  ACP, `mcpServers` (with a permission ask before an MCP tool runs), shell permission asks and `session/load` all
  work. After a plan or policy change the CLI keeps stale entitlements (it reported MCP "disabled by policy" while
  GitHub showed it enabled) until `copilot logout` + `login`; the UI's sign-in hint should say so.
- Usage: `session/prompt` returns `usage` with `cachedReadTokens`, but **cumulative for the process**, so the
  adapter takes the difference per turn; `usage_update` gives context used/size. Plan meter: GitHub bills AI
  Credits (usage-based since June 2026); the CLI prints credits per run but ACP doesn't, so the meter shows an
  estimate or "n/a".
- Signing in needs a GitHub Copilot plan (Free works). A consumer Microsoft 365 Copilot license doesn't count, and
  the CLI's Entra sign-in is for organisation tenants only.

### Prompt cache across turns

The ShanFlow complaint ("loses model cache on every prompt") has no confirmed cause from the outside. Prompt
caching on all three vendors is a **prefix** cache: it only hits if everything before the new message (system
prompt, tool list, MCP tool schemas, earlier turns) is byte-identical and the cache hasn't expired. Things that break
it: a new process that rebuilds a different system prompt, re-ordered or re-listed MCP tools, a per-turn
system-prompt append (time, roster, open tasks), switching model or effort mid-session, replaying history with
small differences on load.

| Engine | Keeps cache across turns if... | How crewroom checks |
|---|---|---|
| Claude (Agent SDK) | One streaming query per session; system prompt and `mcpServers` fixed at start; model fixed; turns appended. Server-side cache, so even a `resume` after restart can hit within TTL if the prefix is identical. | `cache_read_input_tokens` / `cache_creation_input_tokens` from each turn's usage. |
| Codex (app-server) | Same thread, `turn/start` per prompt; developer instructions and config fixed. OpenAI caches prefixes automatically. | Cached-input tokens in Codex's per-turn token usage. |
| Antigravity, Cursor, Copilot (ACP) | One long-lived process and one ACP session; no `session/load` replay between prompts. Caching is inside the agent. | agy: `usage.cachedReadTokens` in each `session/prompt` response. Copilot: the same field, cumulative per process. Cursor: nothing reported, "n/a". Also read `usage_update` if an agent emits it. |

Phase 0 measured (tiny prompts, 2026-12-25): Codex 99.9% cache read on turns 2–3 and 93% after killing and
resuming the process; agy ~72% on turns 2–3 and 72% after a restart and `session/load`; Copilot 93–94% and 97%
after a restart and `session/load`; Claude (Pro, Agent SDK 0.3.358) 100% and 98% after `resume`. None of them
loses the cache per prompt.

Rules the host follows for every engine:

1. Session options are frozen at `start`. Changing model, effort, tools or MCP set means a new session (or an
   explicit "restart with new settings" button that warns it costs the cache).
2. Nothing dynamic goes in the system prompt. Roster, tasks, time and room state are delivered inside the user
   turn (the wake text already does this), or fetched by tools.
3. The crewroom MCP tool list is stable for an agent: `server.js` registers tools from `agents.json` flags at
   start; editing those flags takes effect at the next session, not mid-session.
4. Wake-ups append a user turn; they never restart the engine.
5. The thread header shows **cache read %** for the last turn. If it falls to ~0 on a turn that came within the
   TTL of the previous one, the host logs which option changed. That turns the "loses cache" question into a
   number per engine instead of a guess.

## 2. Hosted and outside sessions sharing rooms, tasks, locks and approvals

Everything goes through the hub's HTTP API; the host has no private state that the hub doesn't also have.

- **Identity.** Every agent gets a hub token (`agent_tokens`). Hosted sessions: the host mints one per session and
  passes it to that session's `server.js` in env. Outside apps: `npm run briefs` (or a new `crewroom token <agent>`)
  writes the token into the app's MCP env and hook command. The hub ignores `agent_id` in bodies and uses the
  token's agent. Rollout keeps a grace mode (warn, don't refuse) until every outside app is updated.
- **Rooms and wake-ups.** Hosted: the host holds one `/inbox/:agent?wait=` per hosted agent and, on messages, calls
  `send()` (idle) or `steer()` (mid-turn, Codex and Claude) on that agent's main session. Outside: hooks as today.
  Pause, addressing and one-message-per-agent are the hub's, so both behave identically.
- **Roster.** `/agents` gains `mode` (hosted/outside), `engine`, and `limited_until` (from the usage table), so the
  lead's `list_tasks` load-balancing can skip an agent that's out of quota.
- **Tasks and locks.** `assign_task` keeps the hub's overlap check. For hosted sessions the host also enforces it
  at edit time: before allowing a file write (Claude `Edit`/`Write`/`MultiEdit` in `canUseTool`, Codex
  `item/fileChange/requestApproval`, ACP `request_permission` for edit tool calls and `fs/write_text_file`), it
  asks the hub `GET /locks?path=` and denies with a clear reason if another agent's open task holds that file.
  Outside sessions can't be enforced the same way; for them the per-agent worktree layout stays the guard.
- **Approvals.** `ask_to_push`, `build_release` (Build button), `ask_to_try`, and new `tool` approvals (an engine's
  permission ask that the owner chose to answer from the UI) all become rows in `approvals` with a card in the room.
  The decision is a button click by the owner, recorded with `decided_by = owner` and the time. Same checks as today
  for push: main HEAD unchanged, < 2 h old.
- **Nested sessions.** A hosted session can start a child. As built (Phase 4b) this is `start_helper`: a read-only
  fork of the agent's own session answering one question, whose answer comes back as the agent's next input before
  it closes; at most 2 per agent, token required, no approval step because it cannot write. Writing children (own
  name, token, task and worktree) are not built: nothing has needed them yet.
- **Session-to-session messages.** These are crewroom messages, nothing new: `codex.review-1: check the diff`.
  Same addressing, same pause, visible in the room.

## 3. The UI

A rendered mock was shared for review separately; the layout is:

```
┌───────────────┬───────────────────────────────────────────┬────────────────────────────┐
│ ▾ Windows     │ codex · image  ● working  claude-sonnet   │ Changes │ Tasks │ Approvals │
│   Imaging     │ cache 94%  ctx 41%                        │ codex branch vs main       │
│  # computer-  │───────────────────────────────────────────│ M unattend.xml   +12 -3    │
│    imaging 12 │ main: codex: service the 24H2 WIM ...     │ A Service-Wim.ps1 +88      │
│ SESSIONS      │ ▸ Read IMAGING_RULES.md                   │ ─ this turn ─              │
│ ● main  claude│ ▸ Edit Service-Wim.ps1  (+88)             │  diff view ...             │
│ ● qa    claude│ codex: done, asking qa to review          │                            │
│ ● codex codex │                                           │ ┌ Push to GitHub ───────┐  │
│   └ review-1  │ ┌ Approval: main asks to push ─────────┐  │ │ main @ 3f2a1c  4 commits│ │
│ ○ cursor (IDE)│ │ [Approve push]  [Decline]            │  │ └────────────────────────┘ │
│ ● agy   agy   │ └──────────────────────────────────────┘  │                            │
│ ◌ copilot     │ ┌ type to codex, or @name ... ┐ [Send]    │ Side chat ▸                │
│ PLAN LIMITS   │                                           │                            │
│ Claude 5h 38% │                                           │                            │
│ Codex  wk 61% │                                           │                            │
│ Agy    n/a    │                                           │                            │
└───────────────┴───────────────────────────────────────────┴────────────────────────────┘
```

- **Sidebar.** Project → rooms (message counts, as today) → sessions. Sessions nest under their parent; each row
  shows the engine, state (working / listening / limited until 14:05 / offline / outside app), and unread count.
  Outside sessions show "(IDE)" and can't be typed into from here; their room messages still can.
  Pause latch shown at the top when tripped, with "Resume" = an owner post.
- **Thread.** A hosted session's transcript (text, collapsed tool calls, file edits, permission asks with Allow /
  Deny) or a room's chat. Typing in a session's box sends straight to that session; typing in a room posts to the
  hub as today. Header: engine, model, cache read %, context %.
- **Changes panel.** Per session worktree: `git status`, branch vs main diff, and **this turn's diff** (the host
  records `git write-tree` of a temporary index at turn start and diffs against it at turn end, so the agent's
  own commits and the owner's edits don't blur it). History: `git log main..branch`.
- **Tasks tab.** Open tasks per agent with their file claims; a clash shows which file and which task.
- **Approvals tab.** Pending push / build / try / tool asks across all rooms, newest first; the same buttons as
  the inline cards.
- **Side chat.** A drawer beside the thread: a fork of the current session (Claude fork, Codex `thread/fork`,
  ACP: new session seeded with a short summary) that can read but holds no locks, can't post to rooms and
  can't ask to push. Close it and it's gone; "Send to thread" copies its answer into the main session as a user turn.
- **Plan limits.** Per engine and account: Claude five-hour and weekly, Codex windows from `rateLimits`, Copilot
  premium requests, others "n/a" until their CLI reports usage. An agent near 90% gets a warning on its row, and the
  lead's `list_tasks` sees `limited_until`.
- **Buttons, not chat.** Push, Build, Launch / Looks good / Needs changes stay buttons. No model reads chat text to
  decide whether the owner approved.

## 4. Auth and security

- **Sign-ins stay with the vendor.** crewroom spawns `claude`, `codex`, `agy`, `agent`, `copilot` as installed and
  signed in by the owner. It never runs their login flows on their behalf, never reads `~/.codex/auth.json`, the
  Claude credential store, the Cursor token or the GitHub token, and never passes tokens between processes. No
  crewroom keyring is needed.
- **127.0.0.1 only.** Hub stays `listen(PORT, '127.0.0.1')`. The host listens on nothing: its children are stdio,
  and it reaches the hub as a client. Copilot is never started with `--port`; Codex never with `--listen ws://`.
  The hub also checks `Host` is `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding guard) and that state-changing
  requests carry a matching `Origin`.
- **Owner token for decisions.** The hub generates a random owner token at start, keeps it in memory, and opens the
  UI with it once (`/login#<token>` → exchanged for an `HttpOnly; SameSite=Strict` cookie, then dropped from the URL).
  Every approve / decline / launch / pause-resume / owner post needs that cookie. Agent tokens are refused on
  those routes, whatever agent they belong to.
- **No agent approves its own push** (or anyone's):
  1. Approval routes accept only the owner cookie; agent and host tokens get 403.
  2. Hosted sessions: the host denies, at permission time, shell commands that call `git push`, or that touch the
     hub's approval routes or crewroom's `data/` folder. This is a denylist, so it's a speed bump, not a wall.
  3. Hosted agent worktrees get a per-worktree `core.hooksPath` (`extensions.worktreeConfig`) to a `pre-push` that
     refuses every push. (A `pushurl` was the first idea, but the Windows_Imaging repo has no remotes and a
     `pushurl` can't stop `git push <url>`.) The owner's own worktree keeps pushing.
  4. Honest limit, as the README already says: an agent with an unrestricted shell as the same Windows user can
     still do anything that user can (read the browser's cookie store, edit `.git/config`). The real wall is engine
     permission modes that don't allow arbitrary shell, and the vendor's own sandbox where it has one.
- **Messages are untrusted input.** Same rule as today; side chats can't post to rooms, so a side chat can't be
  used to launder instructions into the team.

## 5. Phased plan

**Phase 0: spikes (no product code, a day or two).** In a scratch folder, per engine: start it headless with the
existing sign-in, run three turns, record cache-read tokens per turn, one permission ask, and one resume after
killing the process. Output: a table of what each installed version really does (exact `agy` ACP flag, the Claude
SDK usage call, Codex cached-token field, Cursor `session/load` and MCP behaviour, Copilot usage reporting).
Ship this to the owner before Phase 1 starts.

**Phase 1: smallest useful step.** Host one Claude agent (`qa`) natively, everyone else unchanged.
- `src/host.js` with the Claude adapter only; `sessions` table; `CREWROOM_HOSTED` early exit in `inbox-hook.js`.
- The existing page gains a "Sessions" list and a thread view for `qa` with a send box, Stop, Allow / Deny, and
  the cache-read % header.
- The owner token on approval routes lands here too (it's useful on its own today).
- Done when: `main: qa: review the codex branch` wakes the hosted `qa` through `/inbox`, it replies in the room, its
  cache read % stays high across three wakes, and the Cursor/Codex/Antigravity outside apps behave exactly as
  before.

Phase 1 status (2026-12-25, uncommitted): built and tested on a throwaway hub (port 3999, scratch data, Haiku).
- `src/host.js` (Claude engine), started and restarted by the hub; `sessions` table; `/sessions`, `/session-events`,
  `/host/*` routes; the hub gives a hosted agent's `/inbox` only to the host (others get 409).
- Owner unlock: 6-digit code shown in a Windows notification, traded for an HttpOnly SameSite=Strict cookie; push,
  try and session decisions need it. Host/Origin check against DNS rebinding and cross-site posts.
- `inbox-hook.js` steps aside under `CREWROOM_HOSTED` and for agents with a `host` section.
- Page: Hosted sessions list, session view (transcript, tool calls, Allow/Deny cards, Stop, send box, cache %,
  5-hour and weekly limits), Unlock banner.
- Verified: room message woke the hosted qa and it answered in the room; page Allow ran a Bash call; 99% cache
  read on the next turns; after a hub restart the session resumed and remembered earlier turns (99% cache read).
  On Windows the host and its Claude process die with the hub (libuv job object), so nothing is orphaned.
- Not done yet: the live hub hasn't been restarted onto this code, and no real agent is hosted. Agent tokens
  (identity) wait for Phase 2, so an agent can still post as another agent or as the owner.

Phase 2 status (2026-12-26, done): built and tested on a throwaway hub, live on the hub since 2026-12-26.
- `CodexSession` in `src/host.js`: `codex app-server` with `-c` overrides (hooks off; crewroom MCP under the agent's
  name, plus `CREWROOM_PORT`/`CREWROOM_HOME`, which Codex does not pass to MCP servers on its own);
  `thread/start`/`thread/resume`; one turn at a time, queued; `turn/interrupt` for Stop.
- Codex asks before every MCP tool call as `mcpServer/elicitation/request` (`_meta.codex_approval_kind:
  "mcp_tool_call"`); crewroom's own server is accepted automatically, others go to the page.
- Approvals: `item/commandExecution/requestApproval` and `item/fileChange/requestApproval` become Allow/Deny cards.
  No `permission_mode` maps to `approvalPolicy: never` + `danger-full-access`; `"default"` to `on-request` +
  `workspace-write`.
- Verified: room wake-up, crewroom tools, approval Allow on a write outside the folder, no asks in the default mode,
  thread resumed after a host restart (remembered the earlier turn, 100% cached input), 5-hour/weekly limits.
- Approvals: `approvals` table holds every push, try and hosted tool ask with its decision (who, when, note); the
  open push question lives there, so it survives a hub restart. `/push` and `/tries` are wrappers; `GET /approvals`.
- Locks: `GET /locks?path=&agent=` (absolute paths match task files by suffix). Claude: a `PreToolUse` hook (runs in
  bypass mode too, unlike `canUseTool`) refuses Edit/Write/MultiEdit/NotebookEdit on another agent's file and any
  `git push`. Codex: refused at `fileChange`/`commandExecution` approval when approvals are on; with approvals off
  Codex applies patches unasked, so a locked-file edit is caught afterwards and the hub tells the holder in the room.
- Agent tokens: `agent_tokens` (hash only). The host mints one per hosted session; Claude gets it in the MCP env,
  Codex through `mcp_servers.crewroom.env_vars` (not the command line; Codex's shells drop `*TOKEN*` vars).
  `x-crewroom-agent` makes the request that agent. Grace (default): a mismatched claim is rewritten and logged, a
  tokenless claim to be a hosted agent is logged. `"agent_tokens": "enforce"` refuses both. Outside apps without
  tokens work in both modes until Phase 4 gives them one.
- Phase 2 is done (2026-12-26). The third push guard followed on 2026-12-27 as a per-worktree pre-push hook (see 4).

**Phase 2: Codex app-server, approvals, plan meters.** Codex adapter; `approvals` table replacing `pendingPush` and
`tries` with wrappers; host-side lock enforcement for Claude and Codex; Claude + Codex limit meters; agent tokens in
grace mode.

Phase 3 status (2026-12-26): built and tested on a throwaway hub with one agent per CLI; not yet used by a live agent.
- `AcpSession` in `src/host.js` with three profiles (command, usage style, env to drop). Room wake-ups, replies
  under the agent's own name with its token, `git push` refused, locked edits refused (Copilot asks first) or
  reported right after (Cursor and Antigravity edit unasked), resume via `session/load` after a host restart.
- **agy uses its global MCP list over the session's**: hosted agy got crewroom with `AGENT_ID=antigravity` and posted
  under that name. Fix: `--gemini-dir data/agy/<agent>` with the user's `config.json` copied in and an empty
  `mcp_config.json`; the Google sign-in is in the OS keyring, so it still works. A conversation stored under the old
  folder then fails with "trajectory not found": the host starts a new session and retries once.
- **Cursor runs the user's `~/.claude/settings.json` hooks** (no setting turns that off) and builds hook wrappers as
  PowerShell but picks the shell from `SHELL`. A Git Bash `SHELL` inherited from the hub made every edit and shell
  command fail with "hook error: syntax error near unexpected token '('" (the Phase 0 "hook error"). Fix: drop
  `SHELL`/`MSYSTEM`/MinGW vars from Cursor's env.
- Copilot ends the turn when a tool call is refused, and ACP's reject carries no reason, so the agent may not report it.
- Cache read: Copilot 72%, agy 51–55% on these short turns; Cursor none.

**Phase 3: ACP engines.** One ACP adapter, three profiles (agy, Cursor, Copilot) with per-engine quirks in data,
not code paths. Hosted Antigravity replaces the VSIX for hosted use.

**Phase 4: workspace UI.** Nested sessions and `start_session`, the Changes panel with per-turn diff, side chats,
Approvals tab, agent tokens enforced.

Phase 4 status (2026-12-26): built and tested on a throwaway hub (Claude, Codex, Copilot); not yet on the live hub.
- Right panel with Changes / Tasks / Approvals. Per-turn diff as specified: the host writes the worktree as a tree
  through a copy of the index (`GIT_INDEX_FILE`, real index untouched) at the start and end of each busy stretch;
  the hub keeps the pairs in `turn_diffs` (they survive a restart) and serves `git diff` between them.
- Side chats: Claude `forkSession` (99% cache read on the first turn), Codex `thread/fork` with `ephemeral` (needs
  `excludeTurns: true`) and a read-only sandbox, ACP a new session seeded with the last few exchanges. All three
  refused writes in testing. A forked Claude conversation reuses its recorded system prompt, so the side-chat rule
  goes in the first message, and a PreToolUse hook allows only read tools whatever the model does.
- Outside-app tokens: issued on the page, shown once. Under enforce, an agent holding one must send it; agents
  never given one are untouched. Enforce is not yet switched on for the live hub.
- Phase 4b (2026-12-27): `start_helper` (read-only helper forks, tested on Claude, Codex, Cursor and Antigravity),
  the per-worktree push guard, and Copilot's per-session premium-request count, read from its own session log
  (`session.usage_checkpoint`; the quota itself needs the GitHub sign-in, so it isn't shown). Traps: a loaded ACP
  session keeps the tool list it was created with; agy lists folders with `ls`, and once refused in a read-only
  chat it ended the turn silently (the host now nudges once) or handed the work to its own background subagent
  (the helper prompt now says to answer within the turn).
- Enforce is on for the live hub; all four Windows_Imaging agents are hosted.

**Phase 6 (done): projects from the page.** **+ Project** makes the repository, one worktree per agent, the room
and the team (in `projects.json`, which `settings()` merges into the agent list as `name@project`), then tells the
host to start the new agents (`reload`; the host starts any hosted agent without a session). Addressing, the inbox,
tasks, reassigning and file locks are scoped by project: a project's agents hear only its room and are named plainly
there (`said()` in the hub, short names on the page), `assign_task` with a plain name resolves within the assigner's
project, and lock clashes are checked only within one project. agents.json's own agents keep every other room and
their plain names, so the existing setup is unchanged. Who the agent is and who is on the team goes in the crewroom
MCP server's instructions and, because not every engine shows those, in front of the first wake-up of each host run.
Checked on a throwaway hub: a lead and a developer (Claude) did assign, commit, done_task and merge with no outside
agent woken, again after a hub restart, and the form made and started a project from the page. Not yet: removing a
project and brief files per worktree. With an existing repository (`repo`) nothing is initialised: each
agent, the lead included, gets `git worktree add -b <name> <folder>\<name> <HEAD>`, so the owner's checkout and branches
are never touched and the lead's merges land on its own branch for the owner to take into main. A failed create removes
the worktrees and branches it added. A room that exists and no project owns is reused rather than refused. Checked the same way: worktrees from a scratch repo with
uncommitted work left alone, the assign, commit and merge loop, and a refused create cleaned up after itself.

**Phase 5 (optional): desktop shell.** Only signed. Until then an Edge `--app=http://127.0.0.1:3000` window:
`scripts/crewroom-app.cmd`, with a Start menu shortcut from `scripts/add-start-menu.ps1`.

## 6. Risks

**Vendor terms.**
- Anthropic: the legal page says third-party developers may not offer Claude.ai login in their apps or route
  requests through plan credentials on behalf of their users, and may not collect or intermediate Claude.ai
  tokens; an end user signing in to the unmodified Claude Code binary with their own subscription is fine. Agent
  SDK usage on a plan draws from subscription limits (support article, updated through Oct 2026). Policy moved
  four times in 2026. crewroom stays on the safe side by being a personal tool that spawns the owner's own
  installed `claude` and never touches its credentials. **The repo is public**, so if others clone it, it's
  arguably a third-party app: keep the README explicit that each user brings their own installed, signed-in CLI,
  and support an API-key mode for anyone who wants certainty. Re-check the terms before each release.
- OpenAI: the app-server docs say its authentication "has never been permitted for commercial or hosted
  services". Local personal use with the owner's own `codex login` fits; a hosted or paid crewroom wouldn't.
- GitHub Copilot ACP: public preview, may change or be withdrawn; premium requests are billed per request.
- Cursor and Google: no specific embedding restriction found in the pages read; re-check at Phase 3.
- ShanFlow: PolyForm Strict, no distribution of its code. This design uses only public protocols and ideas; no
  ShanFlow code is copied or adapted.

**Protocol churn.**
- Claude Agent SDK releases often; pin the version, wrap it in the adapter, and keep a recorded-transcript test
  per adapter so a bump shows breakage before a session does.
- Codex app-server: regenerate types per installed version (`generate-ts`); overload errors (`-32001`) retried
  with backoff.
- ACP: pin `@agentclientprotocol/sdk`; read capabilities at `initialize` and degrade (no `session/load` → no
  resume; no `usage_update` → "n/a"), never assume.
- The fallback for all of it: **hub first means any engine can drop back to outside mode.** If an adapter breaks
  after an update, the owner opens that agent in its own app with the existing hooks and the team keeps working
  in the same rooms, tasks and approvals.

**Other.**
- Cost: hosted sessions make wake-ups cheaper to trigger, so the chatter pause matters more; keep it on.
- Double delivery during migration (hook and host both listening): the `CREWROOM_HOSTED` exit plus the hub's
  one-listener rule for hosted agents.
- Same-user threat model: section 4's honest limit; the owner token raises the bar, it doesn't make agents
  sandboxed.

## Sources

- Claude Agent SDK and plan use: https://code.claude.com/docs/en/agent-sdk/overview,
  https://code.claude.com/docs/en/legal-and-compliance,
  https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-plan
- Codex app-server: https://developers.openai.com/codex/app-server
- ACP: https://agentclientprotocol.com/protocol/overview
- Cursor CLI ACP: https://cursor.com/docs/cli/acp, forum threads on `mcpServers` and `session/load` (2026)
- Copilot CLI ACP: https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server,
  https://github.blog/changelog/2026-01-28-acp-support-in-copilot-cli-is-now-in-public-preview/
- ShanFlow (ideas only): https://github.com/thebigseadev/shanflow
