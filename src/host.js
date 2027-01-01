// Crewroom's own host: runs the agents that agents.json gives a "host" section inside crewroom instead of in their
// own app. The hub starts this process (and restarts it), passing a token only the hub and this process know.
//
//   "qa": { ..., "host": { "engine": "claude", "model": "sonnet", "permission_mode": "bypassPermissions" } }
//   "codex": { ..., "host": { "engine": "codex" } }
//
// For each hosted agent it keeps one long-lived engine session, wakes it with the agent's crewroom messages
// (the same /inbox long-poll the app hooks use, so addressing and the chatter pause apply unchanged), feeds it
// what the owner types on the page, and sends the page what happens: text, tool calls, permission asks, usage.
//
// Sign-in stays with each vendor's own tool: the Claude engine runs the Agent SDK's bundled Claude Code, which
// uses the login made with `claude auth login`; the Codex engine runs `codex app-server`, which uses `codex login`.
// This process never reads or passes on a credential.
const path = require('path');
const { spawn } = require('child_process');
const fsSync = require('fs');
const { HUB, DATA, settings, wakeText } = require('./hub-client');

const TOKEN = process.env.CREWROOM_HOST_TOKEN;
if (!TOKEN) { console.error('host.js is started by the hub (it needs CREWROOM_HOST_TOKEN)'); process.exit(1); }
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

// Talking to the hub. Losing it for good (it was stopped) ends this process; the next hub starts a new one.
let hubFailures = 0;
async function hub(pathAndQuery, method = 'GET', body) {
    try {
        const res = await fetch(`${HUB}${pathAndQuery}`, {
            method, headers: { 'Content-Type': 'application/json', 'x-crewroom-host': TOKEN }, body: body ? JSON.stringify(body) : undefined,
        });
        hubFailures = 0;
        const data = await res.json();
        if (!res.ok) throw Object.assign(new Error(data.error || `hub answered ${res.status}`), { status: res.status });
        return data;
    } catch (err) {
        if (err.status) throw err;
        if (++hubFailures >= 5) { log('lost the hub; exiting'); process.exit(0); }
        throw err;
    }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (text, n = 400) => { const s = typeof text === 'string' ? text : JSON.stringify(text); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

// Events go to the hub in small batches so a burst of tool calls is one request.
function eventSender(sessionId) {
    let queue = [], timer = null;
    const flush = async () => {
        timer = null;
        const events = queue; queue = [];
        if (!events.length) return;
        try { await hub(`/host/sessions/${encodeURIComponent(sessionId)}/events`, 'POST', { events }); } catch (err) { log(`events for ${sessionId} lost: ${err.message}`); }
    };
    return (event) => { queue.push(event); if (!timer) timer = setTimeout(flush, 150); };
}

// A queue of user turns that the engine reads as an async iterator: one long-lived session, so the prompt cache
// holds across turns (Phase 0: 100% read on later turns).
function turnQueue() {
    const items = []; let wake = null; let closed = false;
    return {
        push(text) { items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }); if (wake) wake(); },
        close() { closed = true; if (wake) wake(); },
        async *[Symbol.asyncIterator]() {
            for (;;) {
                while (items.length) yield items.shift();
                if (closed) return;
                await new Promise((resolve) => { wake = resolve; });
                wake = null;
            }
        },
    };
}

// Environment for engines: the host's own, minus anything that would make the engine use another app's sign-in
// (CLAUDE*/ANTHROPIC* come from the Claude desktop app when crewroom runs inside it), plus CREWROOM_HOSTED so
// crewroom's app hooks never also listen for this session.
function engineEnv(agent) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k) && k !== 'CREWROOM_HOST_TOKEN'));
    return { ...env, CREWROOM_HOSTED: '1', AGENT_ID: agent };
}
// Git in an agent's folder, read-only as far as the agent's work goes. snapshot() writes the whole worktree (tracked
// changes and untracked files, minus ignored ones) as a tree object through a throwaway copy of the index: the real
// index, HEAD and branch are untouched, and the copied stat cache means only changed files are read again.
const git = (dir, args, env) => new Promise((resolve) => {
    require('child_process').execFile('git', args, { cwd: dir, env: env ? { ...process.env, ...env } : process.env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true, timeout: 60000 },
        (err, stdout) => resolve(err ? null : stdout));
});
async function snapshot(dir) {
    if ((await git(dir, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') return null;
    const index = path.resolve(dir, (await git(dir, ['rev-parse', '--git-path', 'index']) || '').trim());
    const temp = path.join(require('os').tmpdir(), `crewroom-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    try {
        if (fsSync.existsSync(index)) fsSync.copyFileSync(index, temp);
        if ((await git(dir, ['add', '-A'], { GIT_INDEX_FILE: temp })) == null) return null;
        return (await git(dir, ['write-tree'], { GIT_INDEX_FILE: temp }))?.trim() || null;
    } finally { try { fsSync.unlinkSync(temp); } catch { /* never made */ } }
}
const agentFolder = (agent) => settings().agents?.[agent]?.folder || path.join(settings().project?.dir || '', agent);
// The third push guard, after the engine-level refusal and ask_to_push: a pre-push hook that refuses every push,
// set as core.hooksPath in the hosted agent's worktree config only (extensions.worktreeConfig), so the owner's
// own worktree of the same repository keeps pushing and its hooks are untouched. It catches pushes the command
// check cannot see (scripts, aliases, explicit URLs); --no-verify still passes it, which the command check refuses.
const PUSH_GUARD = path.join(DATA, 'push-guard');
async function guardPushes(agent, dir) {
    if ((await git(dir, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') return;
    fsSync.mkdirSync(PUSH_GUARD, { recursive: true });
    fsSync.writeFileSync(path.join(PUSH_GUARD, 'pre-push'),
        '#!/bin/sh\necho "crewroom: refused git push in a hosted agent folder; agents ask with ask_to_push" >&2\nexit 1\n');
    const hooks = PUSH_GUARD.replace(/\\/g, '/');
    if ((await git(dir, ['config', '--worktree', '--get', 'core.hooksPath']))?.trim() === hooks) return;
    const own = (await git(dir, ['config', '--get', 'core.hooksPath']))?.trim();
    if (own && own !== hooks) { log(`${agent}: push guard skipped, the folder already uses core.hooksPath ${own}`); return; }
    if ((await git(dir, ['config', 'extensions.worktreeConfig', 'true'])) == null
        || (await git(dir, ['config', '--worktree', 'core.hooksPath', hooks])) == null) { log(`${agent}: push guard could not be set`); return; }
    log(`${agent}: push guard set (pre-push refuses in ${dir})`);
}

// Tools that only read, or only ask the owner, run without a question; everything else that the engine's own
// permission mode would ask about comes to the page as Allow / Deny.
const QUIET_TOOLS = /^(Read|Glob|Grep|LS|TodoWrite|mcp__crewroom__(send_message|read_messages|list_rooms|search_notes|read_note|list_skills|get_skill|list_tasks|done_task|ask_to_push|ask_to_try|start_helper))$/;
const ASK_TIMEOUT = 30 * 60 * 1000;
// Pushing is the owner's decision on the page (ask_to_push), never an agent's shell command. A denylist, so a
// speed bump rather than a wall: the real guard is that only the hub runs the push command.
const PUSH_COMMAND = /\bgit(\.exe)?\b[^|;&\n]*\bpush\b/i;
const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;

// What every hosted session shares, whatever the engine: registering with the hub, state, waking on the agent's
// crewroom messages when idle, the owner's input / Stop / permission answers, and restarting after a failure.
class HostedSession {
    constructor(agent, config, engine) {
        this.agent = agent;
        this.config = config;
        this.engine = engine;
        this.id = config.side ? config.side.id : `${agent}-${engine}`;
        this.parent = config.side ? config.side.parent : null;
        const send = eventSender(this.id);
        // The last few things said, so a side chat on an engine with no fork can start from a short summary.
        this.recent = [];
        this.send = (e) => {
            if (e.kind === 'user' || e.kind === 'text') this.recent = [...this.recent, `${e.kind === 'user' ? 'User' : 'You'}: ${clip(e.text, 1500)}`].slice(-10);
            if (e.kind === 'text') this.turnTexts.push(e.text);
            send(e);
        };
        this.turnTexts = [];
        this.asks = new Map();
        this.pendingTurns = 0;
        this.idleWaiters = [];
        this.model = config.model || null;
    }

    // A side chat: a read-only fork of a hosted session. No agent token, no room wake-ups, no locks, no pushes.
    get side() { return Boolean(this.config.side); }
    // A helper: a side chat the agent itself started with one question. It answers once, the answer goes back to
    // the main session as its next input, and the helper closes.
    get helper() { return this.config.side?.helper || null; }
    sidePrompt() { return this.helper ? HELPER_PROMPT : SIDE_PROMPT; }

    async knownRef() { return (await hub('/host/sessions')).sessions.find((s) => s.id === this.id)?.engine_ref || null; }

    // The agent token its crewroom MCP server sends, so the hub knows posts really come from this agent.
    async mintToken() { if (this.side) return; this.agentToken = (await hub('/host/tokens', 'POST', { agent: this.agent })).token; }

    // Another agent's open task holding this file, or null. A lookup failure doesn't block the edit.
    async lockFor(file) {
        const full = path.resolve(agentFolder(this.agent), String(file || ''));
        try { return (await hub(`/locks?path=${encodeURIComponent(full)}&agent=${encodeURIComponent(this.agent)}`)).held_by; }
        catch (err) { log(`${this.agent}: lock check failed: ${err.message}`); return null; }
    }
    // Which of these paths another agent's open task holds.
    async heldPaths(changes) {
        const held = [];
        for (const c of changes || []) { const h = await this.lockFor(c.path); if (h) held.push(h); }
        return held;
    }

    // An engine that edits without asking can only be caught afterwards:
    // the room hears about it and the page shows it.
    async afterEdit(item) {
        // Only files that are really there now: an engine can report an edit as finished when its own checks stopped it.
        const real = (item.changes || []).filter((c) => fsSync.existsSync(path.resolve(agentFolder(this.agent), String(c.path || ''))));
        const held = await this.heldPaths(real);
        if (!held.length) return;
        const text = held.map((h) => this.lockText(h)).join(' ');
        this.send({ kind: 'error', text: `Edited a locked file: ${text}` });
        await hub('/host/notice', 'POST', { text: `${held.map((h) => h.agent).filter((v, i, a) => a.indexOf(v) === i).join(', ')}: ${this.agent} just edited a file your open task holds. ${text}` }).catch(() => {});
    }

    lockText(held) { return `${held.file} is in task #${held.task}, which belongs to ${held.agent}. Leave it to them, or ask the lead to move the task.`; }

    async register(state, engineRef) {
        await hub('/host/sessions', 'POST', { id: this.id, agent: this.agent, engine: this.engine, engine_ref: engineRef, folder: agentFolder(this.agent), model: this.model, state, parent: this.parent });
    }

    setState(state) { this.state = state; this.send({ kind: 'state', state }); }

    // Unset means "bypassPermissions", like the app windows these agents ran in before: an ask that nobody is
    // watching times out as a deny and quietly weakens the work. "default" asks on the page.
    permissionMode() { return this.config.permission_mode || 'bypassPermissions'; }

    // One user turn: a wake-up from crewroom or text the owner typed on the page. The first turn of a busy stretch
    // snapshots the worktree first, so the Changes panel can show exactly what this stretch changed.
    turn(text, from) {
        this.send({ kind: 'user', from, text: clip(text, 4000) });
        if (!this.pendingTurns) this.turnTexts = [];
        if (!this.pendingTurns && !this.side) this.ready = snapshot(agentFolder(this.agent)).then((tree) => { this.fromTree = tree; });
        this.pendingTurns++;
        this.setState('working');
        (this.ready || Promise.resolve()).then(() => this.sendTurn(text));
    }

    turnDone() {
        this.pendingTurns = Math.max(0, this.pendingTurns - 1);
        if (this.pendingTurns) return;
        this.setState('idle');
        this.idleWaiters.splice(0).forEach((resolve) => resolve());
        if (this.helper && !this.answered) {
            this.answered = true;
            const answer = this.turnTexts.join('\n\n').trim();
            this.toParent(answer ? `Answer from your helper ${this.id} to your question "${clip(this.helper, 300)}":\n\n${clip(answer, 8000)}` : `Your helper ${this.id} finished without an answer to "${clip(this.helper, 300)}".`);
            this.closeSide();
            return;
        }
        const from = this.fromTree;
        this.fromTree = null;
        if (from) snapshot(agentFolder(this.agent)).then(async (to) => {
            if (!to || to === from) return;
            const out = await git(agentFolder(this.agent), ['diff', '--numstat', from, to]);
            const files = (out || '').split('\n').filter(Boolean).slice(0, 200).map((l) => { const [a, d, ...f] = l.split('\t'); return { file: f.join('\t'), added: a === '-' ? null : Number(a), removed: d === '-' ? null : Number(d) }; });
            if (files.length) this.send({ kind: 'turn_diff', from, to, files });
        }).catch(() => {});
    }

    idle() { return this.pendingTurns ? new Promise((resolve) => this.idleWaiters.push(resolve)) : Promise.resolve(); }

    // Waits for crewroom messages meant for this agent whenever the session is idle, like the app hooks do.
    async listen() {
        while (!this.stopped && !this.side) {
            await this.idle();
            try {
                const { messages } = await hub(`/inbox/${encodeURIComponent(this.agent)}?wait=300`);
                if (messages.length && !this.stopped) this.turn(this.intro() + wakeText(messages), 'crewroom');
            } catch (err) { log(`${this.agent}: inbox: ${err.message}`); await sleep(5000); }
        }
    }

    // A project made on the page has no brief files, and not every engine shows an MCP server's instructions: the
    // first wake-up of each host run says who the agent is and who else is on the team.
    intro() {
        if (this.introduced) return '';
        this.introduced = true;
        const me = settings().agents?.[this.agent];
        const p = me?.project ? settings().projects?.[me.project] : null;
        if (!p) return '';
        const team = Object.entries(p.agents || {}).map(([n, a]) => `- ${n}${n === me.short ? ' (you)' : ''}: ${a.role}`).join('\n');
        return `You are ${me.short} on the project "${p.name}"${p.description ? ` (${p.description})` : ''}, in crewroom room "${me.room}". ` +
            `Your folder is ${me.folder}, a git worktree on branch ${me.branch}. The team, addressed by name in that room, one agent per message:\n${team}\n\n`;
    }

    // Puts a question on the page and waits for Allow / Deny (a deny after 30 minutes with no answer).
    async ask(tool, input, title, signal) {
        const requestId = `${this.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        this.send({ kind: 'permission_ask', request_id: requestId, tool, input: clip(input, 600), title: title || null });
        this.setState('waiting');
        const answer = await new Promise((resolve) => {
            const timer = setTimeout(() => { this.asks.delete(requestId); resolve({ allow: false, note: 'no answer within 30 minutes' }); }, ASK_TIMEOUT);
            this.asks.set(requestId, (a) => { clearTimeout(timer); resolve(a); });
            signal?.addEventListener?.('abort', () => { clearTimeout(timer); this.asks.delete(requestId); resolve({ allow: false, note: 'cancelled' }); });
        });
        this.send({ kind: 'permission_done', request_id: requestId, allow: answer.allow, note: answer.note || '' });
        this.setState(this.pendingTurns ? 'working' : 'idle');
        return answer;
    }

    command(c) {
        if (c.type === 'input') this.turn(c.text, 'owner');
        else if (c.type === 'interrupt') Promise.resolve(this.interrupt()).catch((err) => log(`${this.agent}: interrupt: ${err.message}`));
        else if (c.type === 'side') this.openSide(c.id);
        else if (c.type === 'helper' && !this.side) this.openSide(c.id, String(c.question || ''));
        else if (c.type === 'close' && this.side) this.closeSide();
        else if (c.type === 'permission') { const resolve = this.asks.get(c.request_id); this.asks.delete(c.request_id); if (resolve) resolve({ allow: c.allow, note: c.note }); }
    }

    openSide(id, helper) {
        const seed = this.recent.length ? `Recent conversation in the main session:\n${this.recent.join('\n')}` : '';
        const side = new this.constructor(this.agent, { ...this.config, side: { id, parent: this.id, ref: this.engineRef, seed, helper: helper || null } });
        sessions.set(id, side);
        log(`${this.agent}: ${helper ? 'helper' : 'side chat'} ${id} opening`);
        side.start().then(() => { if (helper && !side.stopped) side.turn(helper, this.agent); }).catch((err) => side.failed(err));
    }

    toParent(text) {
        const parent = sessions.get(this.parent);
        if (parent && !parent.stopped) parent.turn(text, 'helper');
    }

    async closeSide() {
        if (this.helper && !this.answered) { this.answered = true; this.toParent(`Your helper ${this.id} was closed before it answered "${clip(this.helper, 300)}".`); }
        this.stopped = true;
        try { this.close(); } catch { /* already closed */ }
        sessions.delete(this.id);
        await hub(`/host/sessions/${encodeURIComponent(this.id)}/gone`, 'POST', {}).catch(() => {});
        log(`${this.agent}: ${this.helper ? 'helper' : 'side chat'} ${this.id} closed`);
    }

    failed(err) {
        if (this.stopped) return;
        if (this.side) {
            log(`${this.id}: ${err.message}`);
            this.send({ kind: 'error', text: `Side chat ended: ${clip(err.message, 400)}` });
            if (this.helper && !this.answered) { this.answered = true; this.toParent(`Your helper ${this.id} failed: ${clip(err.message, 400)}`); }
            this.setState('error');
            this.stopped = true;
            try { this.close(); } catch { /* already closed */ }
            return;
        }
        log(`${this.agent}: ${err.stack || err.message}`);
        this.send({ kind: 'error', text: clip(err.message, 600) });
        this.setState('error');
        this.stopped = true;
        try { this.close(); } catch { /* already closed */ }
        // Start again in a minute, resuming the same conversation.
        setTimeout(() => {
            const next = new this.constructor(this.agent, this.config);
            sessions.set(next.id, next);
            next.start().catch((e) => next.failed(e));
        }, 60000);
    }
}

// Claude: the Agent SDK's query() in streaming-input mode, one long-lived session (Phase 0: 100% cache read).
class ClaudeSession extends HostedSession {
    constructor(agent, config) { super(agent, config, 'claude'); this.model = config.model || 'sonnet'; }

    async start() {
        const { query } = await import('@anthropic-ai/claude-agent-sdk');
        this.engineRef = this.side ? null : await this.knownRef();
        await this.register('starting', this.engineRef);
        await this.mintToken();
        const env = engineEnv(this.agent);
        this.turns = turnQueue();
        this.query = query({
            prompt: this.turns,
            options: {
                cwd: agentFolder(this.agent),
                model: this.model,
                env,
                // Project settings only: the folder's CLAUDE.md brief loads; the user's own hooks (crewroom's
                // Stop hook among them) and claude.ai connectors don't.
                settingSources: ['project'],
                strictMcpConfig: true,
                permissionMode: this.side ? 'bypassPermissions' : this.permissionMode(),
                allowDangerouslySkipPermissions: this.side || this.permissionMode() === 'bypassPermissions',
                ...(this.side ? { forkSession: true } : {}),
                mcpServers: this.side ? {} : { crewroom: { type: 'stdio', command: process.execPath, args: [path.join(__dirname, 'server.js')], env: { ...env, CREWROOM_AGENT_TOKEN: this.agentToken } } },
                // Hooks run in every permission mode (canUseTool doesn't in bypass): file locks and the push rule.
                hooks: { PreToolUse: [{ hooks: [(input) => this.preToolUse(input)] }] },
                resume: (this.side ? this.config.side.ref : this.engineRef) || undefined,
                canUseTool: (tool, input, opts) => this.permission(tool, input, opts),
            },
        });
        this.setState('idle');
        log(`${this.agent}: claude session ready${this.engineRef ? ` (resuming ${this.engineRef})` : ''}`);
        this.read().catch((err) => this.failed(err));
        this.listen();
    }

    sendTurn(text) {
        // A forked conversation keeps its recorded system prompt, so the side-chat rule goes in the first message.
        if (this.side && !this.seeded) { this.seeded = true; text = `${this.sidePrompt()}\n\n${text}`; }
        this.turns.push(text);
    }
    interrupt() { return this.query?.interrupt(); }
    close() { this.turns?.close(); }

    async read() {
        for await (const m of this.query) {
            if (m.type === 'system' && m.subtype === 'init' && m.session_id && m.session_id !== this.engineRef) {
                this.engineRef = m.session_id;
                await this.register(this.state || 'working', this.engineRef).catch(() => {});
            } else if (m.type === 'assistant') {
                for (const block of m.message.content || []) {
                    if (block.type === 'text' && block.text.trim()) this.send({ kind: 'text', text: block.text });
                    if (block.type === 'tool_use') this.send({ kind: 'tool', id: block.id, tool: block.name, input: clip(block.input, 300) });
                }
            } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
                for (const block of m.message.content) {
                    if (block.type !== 'tool_result') continue;
                    const text = Array.isArray(block.content) ? block.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : block.content;
                    this.send({ kind: 'tool_result', id: block.tool_use_id, error: Boolean(block.is_error), text: clip(text || '', 300) });
                }
            } else if (m.type === 'rate_limit_event') {
                const w = m.rate_limit_info?.unifiedWindows || {};
                this.send({ kind: 'limits', five_hour: w.five_hour || null, seven_day: w.seven_day || null });
            } else if (m.type === 'result') {
                const u = m.usage || {};
                const total = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
                this.send({
                    kind: 'turn_end', outcome: m.subtype, ms: m.duration_ms,
                    usage: { input: u.input_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, read_pct: total ? Math.round(100 * (u.cache_read_input_tokens || 0) / total) : null },
                });
                this.turnDone();
            }
        }
        throw new Error('the engine session ended');
    }

    async preToolUse(input) {
        const deny = (reason) => {
            this.send({ kind: 'error', text: `Refused ${input.tool_name}: ${reason}` });
            return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
        };
        const tool = input.tool_name;
        const args = input.tool_input || {};
        if (this.side && !SIDE_TOOLS.test(tool)) return deny('this is a side chat: it can read and search, nothing else. Answer from what you can read.');
        if ((tool === 'Bash' || tool === 'PowerShell') && PUSH_COMMAND.test(String(args.command || ''))) {
            return deny('crewroom agents never push. Use the ask_to_push tool; the owner approves it on the page and the hub pushes.');
        }
        if (EDIT_TOOLS.test(tool)) {
            const held = await this.lockFor(args.file_path || args.notebook_path);
            if (held) return deny(this.lockText(held));
        }
        return { continue: true };
    }

    async permission(tool, input, opts) {
        if (QUIET_TOOLS.test(tool)) return { behavior: 'allow', updatedInput: input };
        const answer = await this.ask(tool, input, opts?.title, opts?.signal);
        return answer.allow
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: answer.note ? `The owner declined: ${answer.note}` : 'The owner declined this on the crewroom page.' };
    }
}

// Codex: `codex app-server` (JSONL JSON-RPC over stdio), one thread per agent, resumed by its id after a restart
// (Phase 0: 99.9% cached input on later turns, 93% after resume). Sign-in is Codex's own (`codex login`).
const tomlString = (s) => JSON.stringify(String(s).replace(/\\/g, '/'));
class CodexSession extends HostedSession {
    constructor(agent, config) { super(agent, config, 'codex'); this.queue = []; this.activeTurn = null; this.changes = new Map(); }

    rpcStart() {
        const server = path.join(__dirname, 'server.js');
        // -c overrides apply to this process only: crewroom's MCP server under this agent's name, and Codex's own
        // hooks off (crewroom's Stop hook would otherwise long-poll the inbox inside every hosted turn).
        const args = this.side ? ['app-server', '-c', 'features.hooks=false'] : ['app-server', '-c', 'features.hooks=false',
            '-c', `mcp_servers.crewroom.command=${tomlString(process.execPath)}`,
            '-c', `mcp_servers.crewroom.args=[${tomlString(server)}]`,
            '-c', `mcp_servers.crewroom.env.AGENT_ID=${tomlString(this.agent)}`,
            '-c', 'mcp_servers.crewroom.env.CREWROOM_HOSTED="1"',
            // The agent token goes through the environment, not the command line (which any local process can read).
            // Codex drops *TOKEN* variables from the shells it runs, so the agent's own commands don't see it.
            '-c', 'mcp_servers.crewroom.env_vars=["CREWROOM_AGENT_TOKEN"]',
            // Codex hands an MCP server only the env it is told about, so the hub's port and data folder go explicitly.
            ...['CREWROOM_PORT', 'CREWROOM_HOME'].filter((k) => process.env[k]).flatMap((k) => ['-c', `mcp_servers.crewroom.env.${k}=${tomlString(process.env[k])}`])];
        this.child = spawn(this.config.command || 'codex', args, { cwd: agentFolder(this.agent), env: { ...engineEnv(this.agent), CREWROOM_AGENT_TOKEN: this.agentToken }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        this.pending = new Map();
        this.nextId = 1;
        let buf = '';
        this.child.stdout.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (!line) continue;
                let msg;
                try { msg = JSON.parse(line); } catch { continue; }
                if (msg.id !== undefined && !msg.method) {
                    const p = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    if (p) msg.error ? p.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : p.resolve(msg.result);
                } else if (msg.method && msg.id !== undefined) this.serverRequest(msg).catch((err) => log(`${this.agent}: ${msg.method}: ${err.message}`));
                else if (msg.method) this.notification(msg);
            }
        });
        this.child.stderr.on('data', (d) => { const s = String(d).trim(); if (s && !/^\s*$/.test(s)) log(`${this.agent} codex: ${clip(s, 300)}`); });
        this.child.on('error', (err) => this.failed(err));
        this.child.on('exit', (code) => this.failed(new Error(`codex app-server exited (code ${code})`)));
    }

    rpc(method, params) {
        return new Promise((resolve, reject) => {
            const id = this.nextId++;
            this.pending.set(id, { resolve, reject });
            this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        });
    }
    notify(method, params) { this.child.stdin.write(JSON.stringify({ method, params }) + '\n'); }
    reply(id, result) { this.child.stdin.write(JSON.stringify({ id, result }) + '\n'); }
    replyError(id, message) { this.child.stdin.write(JSON.stringify({ id, error: { code: -32601, message } }) + '\n'); }

    policy() {
        return this.permissionMode() === 'bypassPermissions'
            ? { approvalPolicy: 'never', sandbox: 'danger-full-access' }
            : { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
    }

    async start() {
        this.engineRef = this.side ? null : await this.knownRef();
        await this.register('starting', this.engineRef);
        await this.mintToken();
        this.rpcStart();
        await this.rpc('initialize', { clientInfo: { name: 'crewroom', version: '1' } });
        this.notify('initialized', {});
        const account = await this.rpc('account/read', {}).catch(() => null);
        const limits = await this.rpc('account/rateLimits/read', {}).catch(() => null);
        if (limits?.rateLimits) this.limits(limits.rateLimits);
        const params = { cwd: agentFolder(this.agent), ...this.policy(), ...(this.config.model ? { model: this.config.model } : {}) };
        let thread = null;
        if (this.side) thread = await this.rpc('thread/fork', { threadId: this.config.side.ref, cwd: agentFolder(this.agent), approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true, excludeTurns: true, developerInstructions: this.sidePrompt() });
        else if (this.engineRef) thread = await this.rpc('thread/resume', { threadId: this.engineRef, ...params }).catch((err) => { log(`${this.agent}: resume failed (${err.message}); starting a new thread`); return null; });
        if (!thread) thread = await this.rpc('thread/start', params);
        this.threadId = thread.thread?.id;
        this.model = thread.model || this.config.model || null;
        await this.register('idle', this.threadId);
        this.setState('idle');
        const plan = account?.account?.planType || account?.planType;
        log(`${this.agent}: codex session ready (${plan ? `plan ${plan}, ` : ''}thread ${this.threadId})`);
        this.listen();
    }

    // Codex runs one turn at a time per thread: a message that arrives mid-turn waits for the next one.
    sendTurn(text) { this.queue.push(text); this.pump(); }
    async pump() {
        if (this.activeTurn || this.starting || !this.queue.length) return;
        const text = this.queue.shift();
        this.starting = true;
        this.lastUsage = null;
        this.turnStarted = Date.now();
        try {
            const r = await this.rpc('turn/start', { threadId: this.threadId, input: [{ type: 'text', text }] });
            this.activeTurn = r?.turn?.id || this.activeTurn || 'pending';
        } catch (err) {
            this.send({ kind: 'error', text: clip(err.message, 600) });
            this.turnDone();
        } finally { this.starting = false; }
    }
    interrupt() { if (this.activeTurn && this.activeTurn !== 'pending') return this.rpc('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurn }); }
    close() { try { this.child?.kill(); } catch { /* gone */ } }

    limits(r) {
        const win = (w) => (w ? { utilization: (w.usedPercent ?? 0) / 100, resetsAt: w.resetsAt, minutes: w.windowDurationMins } : null);
        const all = [r.primary, r.secondary].filter(Boolean);
        this.send({ kind: 'limits', five_hour: win(all.find((w) => w.windowDurationMins <= 600)), seven_day: win(all.find((w) => w.windowDurationMins > 600)) });
    }

    notification({ method, params }) {
        if (params?.threadId && this.threadId && params.threadId !== this.threadId) return;
        const item = params?.item;
        if (method === 'turn/started') this.activeTurn = params.turn?.id || this.activeTurn;
        else if (method === 'item/started' && item) {
            if (item.type === 'commandExecution') this.send({ kind: 'tool', id: item.id, tool: 'shell', input: clip(item.command, 300) });
            else if (item.type === 'mcpToolCall') this.send({ kind: 'tool', id: item.id, tool: `mcp__${item.server}__${item.tool}`, input: clip(item.arguments ?? {}, 300) });
            else if (item.type === 'dynamicToolCall') this.send({ kind: 'tool', id: item.id, tool: item.tool, input: clip(item.arguments ?? {}, 300) });
            else if (item.type === 'fileChange') this.changes.set(item.id, item.changes || []);
        } else if (method === 'item/completed' && item) {
            if (item.type === 'agentMessage' && item.text?.trim()) this.send({ kind: 'text', text: item.text });
            else if (item.type === 'commandExecution') {
                const bad = item.status === 'failed' || item.status === 'declined' || (item.exitCode != null && item.exitCode !== 0);
                this.send({ kind: 'tool_result', id: item.id, error: bad, text: clip(`${item.status}${item.exitCode != null ? ` (exit ${item.exitCode})` : ''}: ${item.aggregatedOutput || ''}`, 300) });
            } else if (item.type === 'fileChange') {
                if (item.status === 'completed' && !this.permissionChecked?.has(item.id)) this.afterEdit(item).catch(() => {});
                this.changes.delete(item.id);
                this.send({ kind: 'tool', id: item.id, tool: 'edit', input: clip((item.changes || []).map((c) => `${c.kind?.type || c.kind} ${c.path}`).join(', '), 300) });
                if (item.status !== 'completed') this.send({ kind: 'tool_result', id: item.id, error: true, text: String(item.status) });
            } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
                const bad = item.status === 'failed' || item.success === false || Boolean(item.error);
                if (bad) this.send({ kind: 'tool_result', id: item.id, error: true, text: clip(item.error?.message || item.status, 300) });
            }
        } else if (method === 'thread/tokenUsage/updated') this.lastUsage = params.tokenUsage?.last || null;
        else if (method === 'account/rateLimits/updated' && params.rateLimits) this.limits(params.rateLimits);
        else if (method === 'error') this.send({ kind: 'error', text: clip(params?.error?.message || params, 600) });
        else if (method === 'turn/completed') {
            const u = this.lastUsage || {};
            const cached = u.cachedInputTokens || 0;
            const input = u.inputTokens || 0;
            this.send({
                kind: 'turn_end', outcome: params.turn?.status || 'completed', ms: Date.now() - (this.turnStarted || Date.now()),
                usage: { input: Math.max(0, input - cached), cache_read: cached, cache_write: u.cacheWriteInputTokens || 0, read_pct: input ? Math.round((100 * cached) / input) : null },
            });
            this.activeTurn = null;
            this.turnDone();
            this.pump();
        }
    }

    // Codex asks before a command or a file change (only when its approval policy says to).
    async serverRequest(msg) {
        const p = msg.params || {};
        if (msg.method === 'item/commandExecution/requestApproval' && PUSH_COMMAND.test(String(p.command || ''))) {
            this.send({ kind: 'error', text: 'Refused a git push: crewroom agents use ask_to_push.' });
            this.reply(msg.id, { decision: 'decline' });
        } else if (msg.method === 'item/fileChange/requestApproval' && (await this.heldPaths(this.changes.get(p.itemId))).length) {
            const held = await this.heldPaths(this.changes.get(p.itemId));
            (this.permissionChecked ||= new Set()).add(p.itemId);
            this.send({ kind: 'error', text: `Refused an edit: ${held.map((h) => this.lockText(h)).join(' ')}` });
            this.reply(msg.id, { decision: 'decline' });
        } else if (msg.method === 'item/commandExecution/requestApproval') {
            const answer = await this.ask('shell', p.commandActions?.map((a) => a.command).join(' && ') || p.command || p.reason || '', p.reason);
            this.reply(msg.id, { decision: answer.allow ? 'accept' : 'decline' });
        } else if (msg.method === 'item/fileChange/requestApproval') {
            (this.permissionChecked ||= new Set()).add(p.itemId);
            const files = (this.changes.get(p.itemId) || []).map((c) => c.path).join(', ');
            const answer = await this.ask('edit', files || p.reason || p.grantRoot || `file change ${p.itemId || ''}`, p.reason);
            this.reply(msg.id, { decision: answer.allow ? 'accept' : 'decline' });
        } else if (msg.method === 'mcpServer/elicitation/request') {
            // Codex asks before an MCP tool call this way. crewroom's own tools always run (as for Claude); another
            // server's form or URL question goes to the page.
            if (!this.loggedElicitation) { this.loggedElicitation = true; log(`${this.agent}: first MCP elicitation: ${clip(p, 600)}`); }
            const allow = p.serverName === 'crewroom' || (await this.ask(`mcp ${p.serverName}`, p.message || p.url || '', p.message)).allow;
            this.reply(msg.id, { action: allow ? 'accept' : 'decline', content: allow && p.mode !== 'url' ? {} : null, _meta: null });
        } else {
            log(`${this.agent}: codex asked ${msg.method}; crewroom does not answer that yet, so it is declined`);
            this.replyError(msg.id, 'not supported by crewroom');
        }
    }
}

// ACP engines (Antigravity, Cursor, Copilot): one client, the differences are data. NDJSON JSON-RPC 2.0 over stdio:
// initialize → session/new (or session/load by stored id) → session/prompt per turn; session/cancel for Stop;
// session/request_permission answered here after the lock and push checks (with no asks, the answer is Allow).
const home = require('os').homedir();
// The newest version folder that holds every file given. The Cursor updater also leaves folders such as
// pending-launchers beside the versions, which sort after them, so only dated names count.
const newestDir = (dir, files = []) => { try { return fsSync.readdirSync(dir).filter((d) => /^\d{4}\.\d+\.\d+/.test(d) && files.every((f) => fsSync.existsSync(path.join(dir, d, f)))).sort().pop() || null; } catch { return null; } };
const ACP_PROFILES = {
    // Antigravity CLI. Usage is per turn, input excluding the cached part. agy prefers its own global MCP list
    // (~/.gemini/config/mcp_config.json) to the session's, so a global crewroom entry would post under the wrong name
    // and without the token: each hosted agent gets its own --gemini-dir under data/agy with the user's settings
    // (config.json, copied fresh each start) and an empty MCP list. The Google sign-in is in the OS keyring, so it
    // still applies.
    antigravity: {
        command: (agent) => {
            const dir = path.join(DATA, 'agy', agent);
            fsSync.mkdirSync(path.join(dir, 'config'), { recursive: true });
            const userConfig = path.join(home, '.gemini', 'config', 'config.json');
            if (fsSync.existsSync(userConfig)) fsSync.copyFileSync(userConfig, path.join(dir, 'config', 'config.json'));
            fsSync.writeFileSync(path.join(dir, 'config', 'mcp_config.json'), '{"mcpServers":{}}\n');
            return [path.join(home, '.gemini', 'bin', 'agy.exe'), 'acp', '--gemini-dir', dir];
        },
        usage: 'turn', inputIncludesCached: false,
        // agy answers its read-only /usage command itself in print mode (no model turn, no tokens): per model group, the
        // fraction left of a 5-hour and a weekly limit and when each resets. The reading is for the signed-in account,
        // so all antigravity sessions share one, taken at most every 5 minutes.
        quota: (agent, model) => agyQuota(agent).then((data) => {
            const groups = data?.groups || [];
            // The group that holds the session's model: Claude and GPT models have their own limits, Gemini the other.
            const thirdParty = /^(claude|gpt)/i.test(model || '');
            const group = groups.find((g) => /claude|gpt/i.test(g.name) === thirdParty) || groups[0];
            if (!group) return null;
            const win = (w) => { const b = (group.buckets || []).find((x) => x.window === w); if (!b || !Number.isFinite(b.remaining_fraction)) return null; const t = Date.parse(b.reset_time); return { utilization: 1 - b.remaining_fraction, resetsAt: t > 0 ? Math.round(t / 1000) : null }; };
            const other = groups.filter((g) => g !== group).map((g) => `${g.name}: ${(g.buckets || []).map((b) => `${b.window} ${Math.round((1 - b.remaining_fraction) * 100)}%`).join(', ')} used`).join('; ');
            return { five_hour: win('5h'), seven_day: win('weekly'), group: group.name, note: other || null };
        }),
    },
    // Cursor CLI. Spawned as its bundled node + index.js (agent.cmd goes through PowerShell and breaks stdio).
    // --trust: the agent folder is trusted for this process; never --yolo. Reports no usage.
    cursor: {
        command: () => {
            const base = path.join(process.env.LOCALAPPDATA || '', 'cursor-agent', 'versions');
            const ver = newestDir(base, ['node.exe', 'index.js']);
            if (!ver) throw new Error(`Cursor CLI not found under ${base}; install it and run "agent login"`);
            return [path.join(base, ver, 'node.exe'), path.join(base, ver, 'index.js'), '--trust', 'acp'];
        },
        usage: 'none',
        // Cursor writes its hook wrappers (it also runs the user's ~/.claude/settings.json hooks) as PowerShell on
        // Windows but picks the shell from SHELL; a Git Bash SHELL inherited from the hub makes every edit and command
        // fail with "hook error: syntax error near unexpected token '('".
        dropEnv: ['SHELL', 'MSYSTEM', 'MSYSTEM_PREFIX', 'MINGW_PREFIX', 'MINGW_CHOST', 'MSYSTEM_CHOST', 'MSYSTEM_CARCH', 'MINGW_PACKAGE_PREFIX', 'TERM', 'OSTYPE', 'SHLVL'],
    },
    // Copilot CLI (npm -g @github/copilot). Usage is cumulative per process, input including the cached part.
    copilot: {
        command: () => {
            const root = process.platform === 'win32'
                ? require('child_process').execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm root -g'], { encoding: 'utf8', windowsHide: true }).trim()
                : require('child_process').execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
            return [process.execPath, path.join(root, '@github', 'copilot', 'npm-loader.js'), '--acp'];
        },
        usage: 'cumulative', inputIncludesCached: true,
        // Copilot keeps no quota reading anywhere crewroom may look (that would take the GitHub sign-in); its own session
        // log does count the premium requests the session has used, in its latest session.usage_checkpoint.
        premiumRequests: (sessionId) => {
            if (!sessionId || !/^[\w-]+$/.test(sessionId)) return null;
            const file = path.join(home, '.copilot', 'session-state', sessionId, 'events.jsonl');
            try {
                const size = fsSync.statSync(file).size, len = Math.min(size, 512 * 1024), buf = Buffer.alloc(len);
                const fd = fsSync.openSync(file, 'r');
                try { fsSync.readSync(fd, buf, 0, len, size - len); } finally { fsSync.closeSync(fd); }
                const line = buf.toString('utf8').split('\n').reverse().find((l) => l.includes('"session.usage_checkpoint"'));
                const n = line ? JSON.parse(line).data?.totalPremiumRequests : null;
                return Number.isFinite(n) ? n : null;
            } catch { return null; }
        },
    },
};
let agyReading = { at: 0, promise: null };
function agyQuota(agent) {
    if (agyReading.promise && Date.now() - agyReading.at < 5 * 60000) return agyReading.promise;
    agyReading.at = Date.now();
    const dir = path.join(DATA, 'agy', agent);
    agyReading.promise = new Promise((resolve) => {
        require('child_process').execFile(path.join(home, '.gemini', 'bin', 'agy.exe'), ['-p', '/usage', '--output-format', 'json'],
            { cwd: dir, encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, out) => {
                let data = null;
                try { const j = JSON.parse(out); if (j.command?.name === 'usage') data = j.command.data; } catch { /* no reading this time */ }
                if (!data) { log(`antigravity: no /usage reading (${err ? err.message : 'unexpected output'})`); agyReading.at = 0; }
                resolve(data);
            });
    });
    return agyReading.promise;
}
const QUIET_ACP =/\b(send_message|read_messages|list_rooms|search_notes|read_note|list_skills|get_skill|list_tasks|done_task|ask_to_push|ask_to_try|start_helper)\b/;
class AcpSession extends HostedSession {
    constructor(agent, config) {
        super(agent, config, config.engine);
        this.profile = ACP_PROFILES[config.engine];
        this.queue = [];
        this.busy = false;
        this.text = '';
        this.toolKinds = new Map();
        this.lastTotals = null;
    }

    rpcStart() {
        const [cmd, ...args] = this.config.command ? [].concat(this.config.command) : this.profile.command(this.agent);
        const env = engineEnv(this.agent);
        for (const k of this.profile.dropEnv || []) delete env[k];
        this.child = spawn(cmd, args, { cwd: agentFolder(this.agent), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        this.pending = new Map();
        this.nextId = 1;
        let buf = '';
        this.child.stdout.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (!line) continue;
                let msg;
                try { msg = JSON.parse(line); } catch { continue; }
                if (msg.id !== undefined && !msg.method) {
                    const p = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    if (p) msg.error ? p.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : p.resolve(msg.result);
                } else if (msg.method && msg.id !== undefined) this.clientRequest(msg).catch((err) => { log(`${this.agent}: ${msg.method}: ${err.message}`); this.replyError(msg.id, err.message); });
                else if (msg.method === 'session/update') this.update(msg.params?.update || {});
            }
        });
        this.child.stderr.on('data', () => { /* the CLIs log progress here; nothing crewroom needs */ });
        this.child.on('error', (err) => this.failed(err));
        this.child.on('exit', (code) => this.failed(new Error(`${this.engine} ACP server exited (code ${code})`)));
    }
    rpc(method, params) {
        return new Promise((resolve, reject) => {
            const id = this.nextId++;
            this.pending.set(id, { resolve, reject });
            this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }
    notify(method, params) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
    reply(id, result) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
    replyError(id, message) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message } }) + '\n'); }

    mcpServers() {
        if (this.side) return [];
        const env = { AGENT_ID: this.agent, CREWROOM_HOSTED: '1', CREWROOM_AGENT_TOKEN: this.agentToken };
        for (const k of ['CREWROOM_PORT', 'CREWROOM_HOME']) if (process.env[k]) env[k] = process.env[k];
        return [{ name: 'crewroom', command: process.execPath, args: [path.join(__dirname, 'server.js')], env: Object.entries(env).map(([name, value]) => ({ name, value })) }];
    }

    async start() {
        this.engineRef = this.side ? null : await this.knownRef();
        await this.register('starting', this.engineRef);
        await this.mintToken();
        this.rpcStart();
        const init = await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'crewroom', version: '1' } });
        const caps = init.agentCapabilities || {};
        const where = { cwd: agentFolder(this.agent), mcpServers: this.mcpServers() };
        let resumed = false;
        if (this.engineRef && (caps.loadSession || caps.sessionCapabilities?.load)) {
            this.loading = true;
            resumed = await this.rpc('session/load', { sessionId: this.engineRef, ...where }).then(() => true, (err) => { log(`${this.agent}: session/load failed (${err.message}); starting a new session`); return false; });
            this.loading = false;
        }
        if (!resumed) await this.newSession();
        await this.register('idle', this.engineRef);
        this.setState('idle');
        log(`${this.agent}: ${this.engine} session ready (${resumed ? 'resumed' : 'new'} ${this.engineRef}${this.model ? `, ${this.model}` : ''})`);
        this.readQuota();
        this.listen();
    }

    // Engines that can report plan limits (antigravity) do so after each turn and at start; never for a side chat.
    readQuota() {
        if (this.side || !this.profile.quota) return;
        this.profile.quota(this.agent, this.model).then((l) => { if (l && (l.five_hour || l.seven_day)) this.send({ kind: 'limits', ...l }); }).catch(() => {});
    }

    async newSession() {
        const s = await this.rpc('session/new', { cwd: agentFolder(this.agent), mcpServers: this.mcpServers() });
        this.engineRef = s.sessionId;
        this.model = s.models?.currentModelId || this.model;
        this.lastTotals = null;
        if (this.config.model && s.models?.availableModels?.some((m) => m.modelId === this.config.model)) {
            await this.rpc('session/set_model', { sessionId: this.engineRef, modelId: this.config.model }).then(() => { this.model = this.config.model; }, () => {});
        }
    }

    sendTurn(text) {
        // ACP has no fork: a side chat is a new session that starts from a short summary of the main one.
        if (this.side && !this.seeded) { this.seeded = true; text = `${this.sidePrompt()}\n\n${this.config.side.seed || ''}\n\n${this.helper ? 'The question' : "The user's question"}:\n${text}`; }
        this.queue.push(text);
        this.pump();
    }
    async pump() {
        if (this.busy || !this.queue.length) return;
        this.busy = true;
        const text = this.queue.shift();
        const started = Date.now();
        const nudge = text === SIDE_NUDGE, textsBefore = this.turnTexts.length;
        this.refusedTurn = false;
        try {
            const prompt = () => this.rpc('session/prompt', { sessionId: this.engineRef, prompt: [{ type: 'text', text }] });
            // A loaded session the engine can no longer find (its store moved or was cleared): start fresh, once.
            const r = await prompt().catch(async (err) => {
                if (!/not.?found/i.test(err.message)) throw err;
                log(`${this.agent}: session ${this.engineRef} is gone (${err.message}); starting a new one`);
                await this.newSession();
                await this.register(this.state, this.engineRef);
                return prompt();
            });
            this.flushText();
            this.send({ kind: 'turn_end', outcome: r?.stopReason || 'end_turn', ms: Date.now() - started, usage: this.usage(r?.usage) });
            const premium = this.profile.premiumRequests?.(this.engineRef);
            if (premium != null && !this.side) this.send({ kind: 'limits', premium_requests: premium });
            this.readQuota();
            // An engine refused a shell command in a read-only chat can end the turn silently (agy lists folders with ls):
            // once per question, tell it why and let it answer with its file tools.
            if (this.side && this.refusedTurn && !nudge && this.turnTexts.length === textsBefore) this.turn(SIDE_NUDGE, 'crewroom');
        } catch (err) {
            this.flushText();
            this.send({ kind: 'error', text: clip(err.message, 600) });
        } finally {
            this.busy = false;
            this.turnDone();
            this.pump();
        }
    }
    interrupt() { if (this.busy) this.notify('session/cancel', { sessionId: this.engineRef }); }
    close() { try { require('child_process').spawnSync('taskkill', ['/T', '/F', '/PID', String(this.child.pid)], { windowsHide: true }); } catch { /* gone */ } }

    // Cache use for the turn, where the engine reports it.
    usage(u) {
        if (!u || this.profile.usage === 'none') return { input: 0, cache_read: 0, cache_write: 0, read_pct: null };
        let input = u.inputTokens || 0, cached = u.cachedReadTokens || 0, write = u.cachedWriteTokens || 0;
        if (this.profile.usage === 'cumulative') {
            const prev = this.lastTotals || { input: 0, cached: 0, write: 0 };
            this.lastTotals = { input, cached, write };
            input -= prev.input; cached -= prev.cached; write -= prev.write;
        }
        const fresh = this.profile.inputIncludesCached ? Math.max(0, input - cached) : input;
        const total = fresh + cached + write;
        return { input: fresh, cache_read: cached, cache_write: write, read_pct: total ? Math.round((100 * cached) / total) : null };
    }

    flushText() { if (this.text.trim()) this.send({ kind: 'text', text: this.text.trim() }); this.text = ''; }

    // Edited files named by a tool call (ACP "locations", or a path in its raw input).
    static paths(tc) {
        const out = (tc.locations || []).map((l) => l.path).filter(Boolean);
        const raw = tc.rawInput || {};
        for (const k of ['path', 'file_path', 'filePath', 'target_file', 'TargetFile']) if (typeof raw[k] === 'string') out.push(raw[k]);
        return [...new Set(out)];
    }

    update(u) {
        if (this.loading) return; // session/load replays the old conversation; the page already has it
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') this.text += u.content.text;
        else if (u.sessionUpdate === 'tool_call') {
            this.flushText();
            this.toolKinds.set(u.toolCallId, u);
            this.send({ kind: 'tool', id: u.toolCallId, tool: u.kind || 'tool', input: clip(u.title || u.rawInput || '', 300) });
        } else if (u.sessionUpdate === 'tool_call_update') {
            const tc = { ...(this.toolKinds.get(u.toolCallId) || {}), ...u };
            this.toolKinds.set(u.toolCallId, tc);
            if (u.status === 'failed') this.send({ kind: 'tool_result', id: u.toolCallId, error: true, text: clip(JSON.stringify(u.rawOutput || u.content || 'failed'), 300) });
            if (u.status === 'completed' && tc.kind === 'edit' && !this.permissionChecked?.has(u.toolCallId)) this.afterEdit({ changes: AcpSession.paths(tc).map((p) => ({ path: p })) }).catch(() => {});
            if (u.status === 'completed' || u.status === 'failed') this.toolKinds.delete(u.toolCallId);
        }
    }

    async clientRequest(msg) {
        if (msg.method !== 'session/request_permission') return this.replyError(msg.id, 'not supported by crewroom');
        const tc = msg.params?.toolCall || {};
        const full = { ...(this.toolKinds.get(tc.toolCallId) || {}), ...tc };
        const options = msg.params?.options || [];
        const pick = (allow) => options.find((o) => o.kind === (allow ? 'allow_once' : 'reject_once')) || options.find((o) => (allow ? /^allow/ : /^reject/).test(o.kind)) || options[0];
        const answer = (allow) => this.reply(msg.id, { outcome: { outcome: 'selected', optionId: pick(allow).optionId } });
        const what = `${full.title || ''} ${JSON.stringify(full.rawInput || {})}`;
        (this.permissionChecked ||= new Set()).add(tc.toolCallId);
        if (this.side && !['read', 'search', 'fetch', 'think'].includes(full.kind)) { this.refusedTurn = true; this.send({ kind: 'error', text: `Refused ${full.kind || 'a tool'} in a side chat: it only reads.` }); return answer(false); }
        if (full.kind === 'execute' && PUSH_COMMAND.test(what)) { this.send({ kind: 'error', text: 'Refused a git push: crewroom agents use ask_to_push.' }); return answer(false); }
        if (full.kind === 'edit') {
            const held = await this.heldPaths(AcpSession.paths(full).map((p) => ({ path: p })));
            if (held.length) { this.send({ kind: 'error', text: `Refused an edit: ${held.map((x) => this.lockText(x)).join(' ')}` }); return answer(false); }
        }
        if (this.permissionMode() === 'bypassPermissions' || QUIET_ACP.test(what)) return answer(true);
        const res = await this.ask(full.kind || 'tool', full.title || clip(full.rawInput || '', 300), full.title);
        answer(res.allow);
    }
}
for (const name of Object.keys(ACP_PROFILES)) ACP_PROFILES[name].Engine = AcpSession;

// Side chats: what they are told, and (Claude) the only tools they get.
const SIDE_PROMPT = 'This is a side chat the user opened beside your main session. Answer questions and look things up, but change nothing: do not edit files, run commands that change anything, post to crewroom or push. Shell commands are off here, even read-only ones like ls or cat: use your file reading, listing and search tools. The main session carries on separately.';
const HELPER_PROMPT = 'You are a helper your main session started to answer one question. Look things up and answer it fully in your reply: your final reply goes back to the main session as it is, and the helper closes when this turn ends, so do the looking yourself within this turn: no subagents or background tasks. Change nothing: do not edit files, run commands that change anything, post to crewroom or push. Shell commands are off here, even read-only ones like ls or cat: use your file reading, listing and search tools.';
const SIDE_NUDGE = 'That command was refused: this chat is read-only and runs no shell commands at all. Answer with your file reading, listing and search tools instead, and reply in text.';
const SIDE_TOOLS = /^(Read|Grep|Glob|LS|NotebookRead|WebSearch|WebFetch|TodoWrite|ToolSearch)$/;

const ENGINES = { claude: ClaudeSession, codex: CodexSession, antigravity: AcpSession, cursor: AcpSession, copilot: AcpSession };
const sessions = new Map();

// Starts every hosted agent that has no session yet: all of them at start, and a new project's after "reload".
async function startMissing() {
    const running = new Set([...sessions.values()].map((s) => s.agent));
    for (const [agent, def] of Object.entries(settings().agents || {})) {
        const config = def?.host;
        if (!config?.engine || running.has(agent)) continue;
        const Engine = ENGINES[config.engine];
        if (!Engine) { log(`${agent}: engine "${config.engine}" is not supported yet`); continue; }
        await guardPushes(agent, agentFolder(agent)).catch((err) => log(`${agent}: push guard: ${err.message}`));
        const session = new Engine(agent, config);
        sessions.set(session.id, session);
        session.start().catch((err) => session.failed(err));
    }
}

async function main() {
    await startMissing();
    // The owner's input, Stop and permission answers, from the page via the hub.
    for (;;) {
        try {
            const { commands } = await hub('/host/commands?wait=30');
            for (const c of commands) {
                if (c.type === 'reload') await startMissing();
                else sessions.get(c.session)?.command(c);
            }
        } catch (err) { log(`commands: ${err.message}`); await sleep(3000); }
    }
}

main().catch((err) => { log(`host failed: ${err.stack || err.message}`); process.exit(1); });
