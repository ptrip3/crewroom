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
const { HUB, settings, wakeText } = require('./hub-client');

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
const agentFolder = (agent) => settings().agents?.[agent]?.folder || path.join(settings().project?.dir || '', agent);

// Tools that only read, or only ask the owner, run without a question; everything else that the engine's own
// permission mode would ask about comes to the page as Allow / Deny.
const QUIET_TOOLS = /^(Read|Glob|Grep|LS|TodoWrite|mcp__crewroom__(send_message|read_messages|list_rooms|search_notes|read_note|list_skills|get_skill|list_tasks|done_task|ask_to_push|ask_to_try))$/;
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
        this.id = `${agent}-${engine}`;
        this.send = eventSender(this.id);
        this.asks = new Map();
        this.pendingTurns = 0;
        this.idleWaiters = [];
        this.model = config.model || null;
    }

    async knownRef() { return (await hub('/host/sessions')).sessions.find((s) => s.id === this.id)?.engine_ref || null; }

    // The agent token its crewroom MCP server sends, so the hub knows posts really come from this agent.
    async mintToken() { this.agentToken = (await hub('/host/tokens', 'POST', { agent: this.agent })).token; }

    // Another agent's open task holding this file, or null. A lookup failure doesn't block the edit.
    async lockFor(file) {
        const full = path.resolve(agentFolder(this.agent), String(file || ''));
        try { return (await hub(`/locks?path=${encodeURIComponent(full)}&agent=${encodeURIComponent(this.agent)}`)).held_by; }
        catch (err) { log(`${this.agent}: lock check failed: ${err.message}`); return null; }
    }
    lockText(held) { return `${held.file} is in task #${held.task}, which belongs to ${held.agent}. Leave it to them, or ask the lead to move the task.`; }

    async register(state, engineRef) {
        await hub('/host/sessions', 'POST', { id: this.id, agent: this.agent, engine: this.engine, engine_ref: engineRef, folder: agentFolder(this.agent), model: this.model, state });
    }

    setState(state) { this.state = state; this.send({ kind: 'state', state }); }

    // Unset means "bypassPermissions", like the app windows these agents ran in before: an ask that nobody is
    // watching times out as a deny and quietly weakens the work. "default" asks on the page.
    permissionMode() { return this.config.permission_mode || 'bypassPermissions'; }

    // One user turn: a wake-up from crewroom or text the owner typed on the page.
    turn(text, from) {
        this.send({ kind: 'user', from, text: clip(text, 4000) });
        this.pendingTurns++;
        this.setState('working');
        this.sendTurn(text);
    }

    turnDone() {
        this.pendingTurns = Math.max(0, this.pendingTurns - 1);
        if (!this.pendingTurns) { this.setState('idle'); this.idleWaiters.splice(0).forEach((resolve) => resolve()); }
    }

    idle() { return this.pendingTurns ? new Promise((resolve) => this.idleWaiters.push(resolve)) : Promise.resolve(); }

    // Waits for crewroom messages meant for this agent whenever the session is idle, like the app hooks do.
    async listen() {
        while (!this.stopped) {
            await this.idle();
            try {
                const { messages } = await hub(`/inbox/${encodeURIComponent(this.agent)}?wait=300`);
                if (messages.length && !this.stopped) this.turn(wakeText(messages), 'crewroom');
            } catch (err) { log(`${this.agent}: inbox: ${err.message}`); await sleep(5000); }
        }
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
        else if (c.type === 'permission') { const resolve = this.asks.get(c.request_id); this.asks.delete(c.request_id); if (resolve) resolve({ allow: c.allow, note: c.note }); }
    }

    failed(err) {
        if (this.stopped) return;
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
        this.engineRef = await this.knownRef();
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
                permissionMode: this.permissionMode(),
                allowDangerouslySkipPermissions: this.permissionMode() === 'bypassPermissions',
                mcpServers: { crewroom: { type: 'stdio', command: process.execPath, args: [path.join(__dirname, 'server.js')], env: { ...env, CREWROOM_AGENT_TOKEN: this.agentToken } } },
                // Hooks run in every permission mode (canUseTool doesn't in bypass): file locks and the push rule.
                hooks: { PreToolUse: [{ hooks: [(input) => this.preToolUse(input)] }] },
                resume: this.engineRef || undefined,
                canUseTool: (tool, input, opts) => this.permission(tool, input, opts),
            },
        });
        this.setState('idle');
        log(`${this.agent}: claude session ready${this.engineRef ? ` (resuming ${this.engineRef})` : ''}`);
        this.read().catch((err) => this.failed(err));
        this.listen();
    }

    sendTurn(text) { this.turns.push(text); }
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
        const args = ['app-server', '-c', 'features.hooks=false',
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
        this.engineRef = await this.knownRef();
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
        if (this.engineRef) thread = await this.rpc('thread/resume', { threadId: this.engineRef, ...params }).catch((err) => { log(`${this.agent}: resume failed (${err.message}); starting a new thread`); return null; });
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

    // Which of these paths another agent's open task holds.
    async heldPaths(changes) {
        const held = [];
        for (const c of changes || []) { const h = await this.lockFor(c.path); if (h) held.push(h); }
        return held;
    }

    // With approvals off Codex applies a patch without asking, so a locked file can only be caught afterwards:
    // the room hears about it and the page shows it.
    async afterEdit(item) {
        const held = await this.heldPaths(item.changes);
        if (!held.length) return;
        const text = held.map((h) => this.lockText(h)).join(' ');
        this.send({ kind: 'error', text: `Edited a locked file: ${text}` });
        await hub('/host/notice', 'POST', { text: `${held.map((h) => h.agent).filter((v, i, a) => a.indexOf(v) === i).join(', ')}: ${this.agent} just edited a file your open task holds. ${text}` }).catch(() => {});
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

const ENGINES = { claude: ClaudeSession, codex: CodexSession };
const sessions = new Map();

async function main() {
    for (const [agent, def] of Object.entries(settings().agents || {})) {
        const config = def?.host;
        if (!config?.engine) continue;
        const Engine = ENGINES[config.engine];
        if (!Engine) { log(`${agent}: engine "${config.engine}" is not supported yet`); continue; }
        const session = new Engine(agent, config);
        sessions.set(session.id, session);
        session.start().catch((err) => session.failed(err));
    }
    // The owner's input, Stop and permission answers, from the page via the hub.
    for (;;) {
        try {
            const { commands } = await hub('/host/commands?wait=30');
            for (const c of commands) sessions.get(c.session)?.command(c);
        } catch (err) { log(`commands: ${err.message}`); await sleep(3000); }
    }
}

main().catch((err) => { log(`host failed: ${err.stack || err.message}`); process.exit(1); });
