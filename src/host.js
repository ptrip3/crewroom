// Crewroom's own host: runs the agents that agents.json gives a "host" section inside crewroom instead of in their
// own app. The hub starts this process (and restarts it), passing a token only the hub and this process know.
//
//   "qa": { ..., "host": { "engine": "claude", "model": "sonnet", "permission_mode": "bypassPermissions" } }
//
// For each hosted agent it keeps one long-lived engine session, wakes it with the agent's crewroom messages
// (the same /inbox long-poll the app hooks use, so addressing and the chatter pause apply unchanged), feeds it
// what the owner types on the page, and sends the page what happens: text, tool calls, permission asks, usage.
//
// Sign-in stays with each vendor's own tool: the Claude engine runs the Agent SDK's bundled Claude Code, which
// uses the login made with `claude auth login`. This process never reads or passes on a credential.
const path = require('path');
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

class ClaudeSession {
    constructor(agent, config) {
        this.agent = agent;
        this.config = config;
        this.id = `${agent}-claude`;
        this.send = eventSender(this.id);
        this.asks = new Map();
        this.pendingTurns = 0;
        this.idleWaiters = [];
        this.query = null;
        this.turns = null;
    }

    async register(state, engineRef) {
        await hub('/host/sessions', 'POST', { id: this.id, agent: this.agent, engine: 'claude', engine_ref: engineRef, folder: agentFolder(this.agent), model: this.config.model || 'sonnet', state });
    }

    setState(state) { this.state = state; this.send({ kind: 'state', state }); }

    async start() {
        const { query } = await import('@anthropic-ai/claude-agent-sdk');
        const known = (await hub('/host/sessions')).sessions.find((s) => s.id === this.id);
        this.engineRef = known?.engine_ref || null;
        await this.register('starting', this.engineRef);
        const env = engineEnv(this.agent);
        this.turns = turnQueue();
        this.query = query({
            prompt: this.turns,
            options: {
                cwd: agentFolder(this.agent),
                model: this.config.model || 'sonnet',
                env,
                // Project settings only: the folder's CLAUDE.md brief loads; the user's own hooks (crewroom's
                // Stop hook among them) and claude.ai connectors don't.
                settingSources: ['project'],
                strictMcpConfig: true,
                // Unset means "bypassPermissions", like the app windows these agents ran in before: an ask that
                // nobody is watching times out as a deny and quietly weakens the work. "default" asks on the page.
                permissionMode: this.permissionMode(),
                allowDangerouslySkipPermissions: this.permissionMode() === 'bypassPermissions',
                mcpServers: { crewroom: { type: 'stdio', command: process.execPath, args: [path.join(__dirname, 'server.js')], env } },
                resume: this.engineRef || undefined,
                canUseTool: (tool, input, opts) => this.permission(tool, input, opts),
            },
        });
        this.setState('idle');
        log(`${this.agent}: claude session ready${this.engineRef ? ` (resuming ${this.engineRef})` : ''}`);
        this.read().catch((err) => this.failed(err));
        this.listen();
    }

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
                this.pendingTurns = Math.max(0, this.pendingTurns - 1);
                if (!this.pendingTurns) { this.setState('idle'); this.idleWaiters.splice(0).forEach((resolve) => resolve()); }
            }
        }
        throw new Error('the engine session ended');
    }

    // One user turn: a wake-up from crewroom or text the owner typed on the page.
    turn(text, from) {
        this.send({ kind: 'user', from, text: clip(text, 4000) });
        this.pendingTurns++;
        this.setState('working');
        this.turns.push(text);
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

    permissionMode() { return this.config.permission_mode || 'bypassPermissions'; }

    async permission(tool, input, opts) {
        if (QUIET_TOOLS.test(tool)) return { behavior: 'allow', updatedInput: input };
        const requestId = `${this.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        this.send({ kind: 'permission_ask', request_id: requestId, tool, input: clip(input, 600), title: opts?.title || null });
        this.setState('waiting');
        const answer = await new Promise((resolve) => {
            const timer = setTimeout(() => { this.asks.delete(requestId); resolve({ allow: false, note: 'no answer within 30 minutes' }); }, ASK_TIMEOUT);
            this.asks.set(requestId, (a) => { clearTimeout(timer); resolve(a); });
            opts?.signal?.addEventListener?.('abort', () => { clearTimeout(timer); this.asks.delete(requestId); resolve({ allow: false, note: 'cancelled' }); });
        });
        this.send({ kind: 'permission_done', request_id: requestId, allow: answer.allow, note: answer.note || '' });
        this.setState(this.pendingTurns ? 'working' : 'idle');
        return answer.allow
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: answer.note ? `The owner declined: ${answer.note}` : 'The owner declined this on the crewroom page.' };
    }

    command(c) {
        if (c.type === 'input') this.turn(c.text, 'owner');
        else if (c.type === 'interrupt') this.query?.interrupt().catch((err) => log(`${this.agent}: interrupt: ${err.message}`));
        else if (c.type === 'permission') { const resolve = this.asks.get(c.request_id); this.asks.delete(c.request_id); if (resolve) resolve({ allow: c.allow, note: c.note }); }
    }

    failed(err) {
        log(`${this.agent}: ${err.stack || err.message}`);
        this.send({ kind: 'error', text: clip(err.message, 600) });
        this.setState('error');
        this.stopped = true;
        try { this.turns?.close(); } catch { /* already closed */ }
        // Start again in a minute, resuming the same conversation.
        setTimeout(() => {
            const next = new ClaudeSession(this.agent, this.config);
            sessions.set(next.id, next);
            next.start().catch((e) => next.failed(e));
        }, 60000);
    }
}

const ENGINES = { claude: ClaudeSession };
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
