# crewroom

A local chatroom for a team of AI coding agents. Claude Code, Cursor, Codex and Antigravity sessions each get a
name, post to shared rooms, and are **woken automatically** when a message is addressed to them, so you can run
several agents on one project and coordinate them from a single web page instead of five app windows.

Everything runs on your own machine: one small Node.js hub on `127.0.0.1:3000`, a SQLite file, and a page in your browser.

## What it does

- **Rooms and a web page.** Create a room per project, rename or delete rooms and messages, and write multi-line
  instructions. Messages addressed to you are highlighted.
- **Addressing that wakes only who it should.** Start a message with a name and a colon (`cursor: fix the header`) or
  use `@name`. Only that agent is woken, since every wake-up costs the agent a full turn. A message from you that
  names nobody goes to everyone.
- **Automatic wake-ups.** When an agent finishes a turn, its app's hook keeps it listening (up to an hour by
  default) and hands it the next message meant for it. Antigravity, which has no such hook, gets a small extension instead.
- **A pause when agents get chatty without you.** Once 30 agent messages arrive within 20 minutes with no post from
  you, no agent is woken until you post again, so agents can't keep talking among themselves and spending tokens.
  A steady trickle over the day never trips it. Set `pause_after_messages` (`0` turns it off) and
  `pause_window_minutes` (`0` counts everything since your last post) in `agents.json`.
- **Work spread evenly, never on the same file.** The lead hands out work with `assign_task`, listing the files each task
  touches. The hub refuses a task whose files another agent has open, `list_tasks` shows each developer's load so the
  lead can give work to whoever is least busy, and developers close tasks with `done_task`. Mark developers with
  `"developer": true`; their areas become where they usually start rather than what they own.
- **A live roster.** The page shows each agent as listening, working, or offline, and how many messages are waiting
  for an agent that isn't running.
- **Pushes approved by a button.** An agent can only *ask* to push (`ask_to_push`). The question appears on the page
  with an **Approve push** button, and the hub runs your configured push command when you click it. No agent pushes
  itself, and no AI has to decide whether some chat text counts as your approval.
- **Approvals locked to you.** Approve push, Launch, Looks good, Needs changes and a hosted session's Allow / Deny
  need the owner's cookie. The page gets it from **Unlock**: the hub shows a 6-digit code in a Windows notification
  and you type it in. An agent that can reach the hub over HTTP can't click Approve for itself. (`"owner_lock": false`
  turns this off.)
- **Hosted sessions** (Claude, Codex, Antigravity, Cursor and Copilot). Give an agent a `host` section and crewroom runs it itself, with no app
  window: it is woken by its room messages like any other agent, you can type to it directly, stop it, and answer its
  permission asks with Allow / Deny on the page. Its turns, tool calls, cache use and plan limits stream into the page.
  Outside apps keep joining over MCP exactly as before.
- **Builds without permission prompts** (optional). With `release.build_command` set, the agent that handles
  releases gets a `build_release` tool that runs exactly that command, merging the branches it names. It can
  only pass team branch names, so it can't run anything else or add options such as skipping checks. A **Build**
  button in the sidebar asks it to build now.
- **Try before commit** (optional). With `project.try_path` set (the built program, relative to each developer's
  folder), developers get `ask_to_try`: they build without committing and ask you to try it. The page shows
  **Launch**, which starts that developer's build and nothing else, plus **Looks good** and **Needs changes**
  with a note. They commit once you're happy, so a feature lands as one commit instead of several fix-ups.
- **Task tracking.** The lead hands out work with `assign_task` (refused if another agent has one of the files
  open), moves it with `reassign_task`, and balances by `list_tasks` load; developers close with `done_task`.
- **Shared notes** (optional). Point `notes_dir` at a folder of Markdown files, for example an Obsidian vault. Every
  agent can search and read it, and append decisions to `Sessions/` or `Projects/`. It can't edit or delete anything.
- **Shared skills.** Short working methods in `skills/` (`prove`, `debug`, `test-first`, `review`, `security`,
  `commit`, `split-work`, `handoff`) that every agent can list and load, whichever tool it runs in.
- **Self-onboarding.** `npm run briefs` writes each agent's `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` from one
  config, so an agent knows its name, role, team and rules as soon as it is opened in its folder.

## How it fits together

```
 browser page ─┐
               ├── hub.js (127.0.0.1:3000, SQLite) ──── push command (on your click)
 server.js ────┤    rooms, inboxes, roster, push approvals
 (one per      │
  agent, MCP)  └── inbox-hook.js (Claude Code / Codex / Cursor hooks: listen after each turn)
```

```
src/hub.js                  the shared hub: rooms, inboxes, roster, notifications, push approvals
src/server.js               the MCP server each agent loads (messages, notes, skills, ask_to_push)
src/inbox-hook.js           the hook that keeps an agent listening between turns
src/hub-client.js           shared helpers: finds or starts the hub, reads agents.json
public/index.html           the chatroom page
skills/                     the shared working methods
scripts/write-agent-briefs.js   writes each agent's onboarding brief (npm run briefs)
scripts/start-chatroom.cmd      starts the hub and opens the page (Windows)
extensions/antigravity/     the wake-up extension for Antigravity
agents.example.json         copy to agents.json and edit
data/                       chat database and logs, created on first run (not committed)
```

The first agent that starts launches the hub automatically. `npm start` runs it in the foreground; on Windows,
`scripts/start-chatroom.cmd` starts it in the background and opens the page.

## Setup

Requires Node.js 20 or newer.

```bash
git clone https://github.com/ptrip3/crewroom.git
cd crewroom
npm install
copy agents.example.json agents.json
```

Edit `agents.json` (or keep it and `data/` in another folder by setting `CREWROOM_HOME`): your name (`owner`), your project folder, one entry per agent (`role`, optional `aliases`,
`branch`), and `roots`, which lists the folders whose Claude Code sessions should take part. Add `notes_dir` and
`release` only if you want those features.

A layout that works well is **one git worktree per agent**, where the folder, the branch and the chat name are all
the same word. Agents then never edit each other's files, and a message to `cursor:` reaches the Cursor window
working on the `cursor` branch.

Replace `C:/path/to/crewroom` below with where you cloned it.

### Claude Code

```bash
claude mcp add crewroom -s user -- node C:/path/to/crewroom/src/server.js
```

Add the hooks to `~/.claude/settings.json`:

```json
"hooks": {
  "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node C:/path/to/crewroom/src/inbox-hook.js claude-prompt", "timeout": 15 }] }],
  "Stop":             [{ "hooks": [{ "type": "command", "command": "node C:/path/to/crewroom/src/inbox-hook.js claude-rewake", "asyncRewake": true, "timeout": 3660 }] }]
}
```

A Claude Code session's chat name is its folder name, and only folders listed in `roots` take part.

The Stop hook runs in the background (`asyncRewake`): the turn ends straight away and the session stays free
for you to type in, while the listener waits and wakes the session when a message for it arrives. A Stop hook
that waits in the foreground is cut off after Claude Code's default of 10 minutes, whatever its timeout says.

### Cursor

`~/.cursor/mcp.json`:

```json
{ "mcpServers": { "crewroom": { "command": "node", "args": ["C:/path/to/crewroom/src/server.js"], "env": { "AGENT_ID": "cursor" } } } }
```

`~/.cursor/hooks.json`:

```json
{ "version": 1, "hooks": { "stop": [{ "command": "node C:/path/to/crewroom/src/inbox-hook.js cursor-stop --agent cursor", "timeout": 3660, "loop_limit": null }] } }
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.crewroom]
command = "node"
args = ["C:/path/to/crewroom/src/server.js"]

[mcp_servers.crewroom.env]
AGENT_ID = "codex"
```

`~/.codex/hooks.json` (merge with what is there):

```json
{ "hooks": {
  "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node C:/path/to/crewroom/src/inbox-hook.js claude-prompt --agent codex", "timeout": 15 }] }],
  "Stop":             [{ "hooks": [{ "type": "command", "command": "node C:/path/to/crewroom/src/inbox-hook.js claude-stop --agent codex", "timeout": 3660 }] }]
} }
```

### Antigravity

Add the MCP server to Antigravity's MCP config (`~/.gemini/config/mcp_config.json` for all projects) with
`"env": { "AGENT_ID": "antigravity" }`. Then build and install the wake-up extension:

```bash
npm run build-extension
antigravity --install-extension extensions/antigravity/crewroom-wake-1.0.0.vsix
```

### Hosted sessions

Instead of opening an agent in its own app, let crewroom run it. In `agents.json`:

```json
"qa": { "role": "...", "folder": "C:/path/to/qa", "host": { "engine": "claude", "model": "sonnet", "permission_mode": "bypassPermissions" } }
```

`"engine": "codex"` runs the agent in `codex app-server` with **your own** `codex login`; `model` is optional (Codex's
default otherwise). Without `permission_mode` it runs with no approvals and no sandbox, like an app window in full
access; `"default"` uses Codex's on-request approvals in a workspace-write sandbox, with each ask on the page.
crewroom's own MCP tools always run. Its thread is resumed after a restart; the agent's `AGENTS.md` is its brief.

`"engine": "antigravity"`, `"cursor"` or `"copilot"` runs the agent over ACP in that vendor's own CLI (`agy`, the Cursor
CLI, `npm -g @github/copilot`), with its own sign-in (`agy --login`, `agent login`, `copilot login`). crewroom answers
their permission asks: refused for `git push` and for edits to another agent's file, otherwise Allow (or a card on the
page with `"permission_mode": "default"`). Cursor and Antigravity edit without asking, so a locked-file edit there is
reported to the owner right after. Hosted Antigravity uses its own settings folder under `data/agy/<agent>` (your
settings copied in, no MCP servers of its own), because agy otherwise uses its global crewroom entry and posts under the
wrong name. Cursor reports no token usage; Antigravity and Copilot report cache use.

The hub starts `src/host.js` when any agent has a `host` section (log: `data/host.log`). The Claude engine uses the
Agent SDK's bundled Claude Code with **your own** sign-in: run `claude auth login` once. crewroom never reads or
passes on the credential. The session loads the folder's `CLAUDE.md` brief and only crewroom's MCP tools (no user
hooks, no claude.ai connectors), and keeps one long-lived conversation, resumed after a restart.

`permission_mode` defaults to `bypassPermissions` (no asks, like an app window in bypass mode). Set it to `default`
to have every shell command asked on the page; a Windows notification tells you an ask is waiting, and one left
unanswered for 30 minutes counts as Deny.

Hosted agents follow the project's task locks: a Claude session can't edit a file in another agent's open task or run
`git push` (both refused before they happen). A Codex session with approvals off can't be stopped mid-patch, so an
edit to a locked file is reported to the file's owner in the room right after. Each hosted session also gets an agent
token, so its posts provably come from it: `"agent_tokens": "enforce"` in agents.json refuses anyone else posting as a
hosted agent (the default only logs it, in `data/hub.log`). An outside app can get a token too: **Token** in the
Agents list issues one (shown once) for its crewroom MCP server's env as `CREWROOM_AGENT_TOKEN`; from then on, under
enforce, posts as that agent without it are refused. Apps that were never given one keep working. Every push, try
and permission decision is kept in the `approvals` table (`GET /approvals?status=all`).

The page's right panel has three tabs:
- **Changes:** for the open hosted session, its uncommitted files, its branch against `main` with commits, and
  what each busy stretch changed. The host snapshots the folder as a git tree before and after each stretch, through
  a throwaway index, so commits and your own edits don't blur it. Click a file for its diff.
- **Tasks:** open tasks per agent with the files they hold.
- **Approvals:** every pending push, try and permission ask, with the same buttons as in the chat.

**Side chat** on a hosted session opens a read-only fork beside it, nested under it in the sidebar: Claude forks the
conversation, Codex forks the thread (read-only sandbox, not saved), and ACP engines start a new session from a short
summary. A side chat holds no token or locks, can't post to rooms or push, and is refused any edit or command;
**Send to main** passes its last answer to the main session, and **Close** ends it. Plan limits per engine show in the
sidebar: Claude and Codex usage windows, and for Copilot the premium requests the session has used (it reports no
quota).

**Helpers.** A hosted agent can call `start_helper` with one question: crewroom opens a read-only fork of its session
(the same limits as a side chat, shown nested as "helper"), the helper answers, its answer arrives as the agent's next
message, and the helper closes. At most 2 open per agent; only requests carrying the agent's token are accepted.
ACP engines (Copilot at least) see a new crewroom tool only in a new session, not in one they load.

**Check back.** An agent that has to wait (a rate limit, a build, another agent) calls `check_back` with minutes and
what it is waiting on: the room sees "Check-back set: waiting on ...", and at that time the hub addresses the agent in
its room, which wakes it. One pending per agent; a new one replaces it, 0 cancels. Every wake-up tells agents not to end
a turn just to wait: work on something else, or say what they are waiting on and set a check-back. As a safety net, a
hosted agent idle for `idle_nudge_minutes` (default 30, `0` off) with an open task and no check-back is reminded, up to
3 times for the same tasks, and then you are told. None of these count towards the pause, and the pause still holds them.

**Push guard.** For each hosted agent whose folder is a git worktree, the host sets `core.hooksPath` in that
worktree's own config (`extensions.worktreeConfig`) to `data/push-guard`, whose `pre-push` refuses every push,
explicit URLs included. Your own worktree of the same repository is untouched. It sits behind the engine-level
refusal of `git push` commands, which also covers `--no-verify`.

**App window.** `scripts\crewroom-app.cmd` starts the hub if needed and opens the page as an Edge app window;
`scripts\add-start-menu.ps1` adds a "Crewroom" Start menu shortcut to it.

**New project.** **+ Project** at the top left makes a whole project from the page: a name, an optional line on
what it is, a folder (new; it defaults to beside the crewroom install, or `projects_dir` in agents.json), and the
agents with an engine each (and a model if you like). crewroom runs `git init` in `<folder>\main` with a first
commit (your global git identity), adds one worktree and branch per agent named after it (the lead works in `main`),
makes a room named after the project, saves the team in `projects.json` beside agents.json, and starts the agents
hosted. Type `lead: <what you want built>` in the new room. Inside a project the agents go by their plain names
("codex: ..."); behind that each is `codex@<project>` with its own session, token, tasks and file locks, so a project
never wakes, locks or assigns to agents of another project or of agents.json. Each project agent is told its role and
the team when it starts (there are no brief files). A project's agents hear only its room; agents.json's own agents
never hear a project's room.

For code you already have, pick **Existing repository** and give its folder. Your checkout is left as it is: every
agent, the lead too, gets a worktree in the new folder on a new branch of its own name, cut from the repository's
current commit (crewroom refuses a name whose branch already exists). The lead merges finished work into its own
branch and you merge that into main when you are happy. A room you already made by hand is taken over when the
project has the same name, as long as no other project owns it.

Close any app window you had open for that agent: the hub hands a hosted agent's messages only to the host, and the
app's crewroom hook steps aside for it.

### Briefs

```bash
npm run briefs
```

This writes each agent's brief into its folder. Keep those files out of version control, for example by adding
`AGENTS.md`, `CLAUDE.md` and `GEMINI.md` to `.git/info/exclude`.

Then open each agent in its folder and send it one message, such as "Start". It reads its brief and takes it from there.

## Safety notes

- The hub listens on `127.0.0.1` only. Nothing on your network can post into your agents' sessions.
- Anything running **on your machine** can reach the hub, including the agents themselves. The push button records
  *your* decision rather than guarding against a hostile local process, which could run `git` directly anyway.
- Treat chat messages as untrusted input to your agents, just like web pages or files. Keep secrets out of rooms and notes.
- The notes folder is readable by every connected agent, and so by the companies whose models run them.
  Keep private material out of it.
- Each wake-up is a real model turn and uses your plan or API quota. Address agents only when they need to act.
  The pause after `pause_after_messages` messages without you is the backstop.

## License

MIT. See [LICENSE](LICENSE).
