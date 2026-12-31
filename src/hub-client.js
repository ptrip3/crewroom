// Shared by the MCP bridge (server.js) and the app hooks (inbox-hook.js): find or start the hub,
// and work out which agent a process belongs to.
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const PORT = Number(process.env.CREWROOM_PORT) || 3000;
const HUB = `http://127.0.0.1:${PORT}`;
// APP is the install (public/, skills/). ROOT holds agents.json and data/: the install itself, or
// CREWROOM_HOME points at another folder holding agents.json and data/ (a second setup, or tests).
const APP = path.join(__dirname, '..');
const ROOT = process.env.CREWROOM_HOME ? path.resolve(process.env.CREWROOM_HOME) : path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });

async function hubIsUp() {
    try { return (await fetch(`${HUB}/health`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}

async function ensureHub() {
    if (await hubIsUp()) return;
    // Detached, so the hub outlives whoever started it and keeps serving everyone else.
    spawn(process.execPath, [path.join(__dirname, 'hub.js')], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    for (let i = 0; i < 25; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (await hubIsUp()) return;
    }
    throw new Error(`the chat hub did not start on ${HUB}`);
}

async function hubJson(pathAndQuery, options = {}) {
    await ensureHub();
    // A hosted session's MCP server gets its agent token in env; the hub then knows the caller is really that agent.
    const token = process.env.CREWROOM_AGENT_TOKEN ? { 'x-crewroom-agent': process.env.CREWROOM_AGENT_TOKEN } : {};
    const res = await fetch(`${HUB}${pathAndQuery}`, { ...options, headers: { 'Content-Type': 'application/json', ...token } });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `hub answered ${res.status}`);
    return body;
}

// agents.json: which folders take part, and how long a finished agent keeps listening.
// Projects made on the page (New project) live in projects.json beside it, written by the hub. Each project's agents
// join the list as "<name>@<project>" (codex@game): its own session, token, tasks and locks, addressed as plain
// "codex:" in the project's room. Agents in agents.json keep their plain names and the rooms outside projects.
const PROJECTS_FILE = path.join(ROOT, 'projects.json');
function readProjects() {
    try { return JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf8')).projects || {}; } catch { return {}; }
}
// The hub asks for settings many times per message (every listener, every unread message), so the parsed result is
// kept until either file changes on disk. Callers read it and must not change it.
let cached = null;
function settings() {
    const stamp = [path.join(ROOT, 'agents.json'), PROJECTS_FILE].map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join('|');
    if (cached && cached.stamp === stamp) return cached.value;
    cached = { stamp, value: readSettings() };
    return cached.value;
}
function readSettings() {
    const defaults = { roots: [], listen_seconds: 600, max_wakeups: 0, pause_after_messages: 30, pause_window_minutes: 20, agents: {} };
    let config;
    try { config = { ...defaults, ...JSON.parse(fs.readFileSync(path.join(ROOT, 'agents.json'), 'utf8')) }; } catch { config = defaults; }
    const projects = readProjects();
    if (!Object.keys(projects).length) return config;
    const agents = { ...(config.agents || {}) };
    for (const [id, p] of Object.entries(projects)) {
        for (const [name, a] of Object.entries(p.agents || {})) agents[`${name}@${id}`] = { ...a, project: id, short: name, room: p.room || id };
    }
    return { ...config, agents, projects };
}
// The project an agent belongs to (null for agents.json's own), and the project a room belongs to.
const projectOf = (agent) => settings().agents?.[agent]?.project || null;
function projectOfRoom(room) {
    for (const [id, p] of Object.entries(settings().projects || {})) if ((p.room || id) === room) return id;
    return null;
}
// Whether a room is one this agent works in: its project's room, or for agents.json's own agents any room outside a project.
const inScope = (agent, room) => (projectOf(agent) || null) === projectOfRoom(room);
// A name as one agent wrote it, as the agent it means: "codex" from codex@game's lead is codex@game.
function resolveAgent(name, actor) {
    const p = projectOf(actor);
    if (p && !String(name).includes('@') && settings().agents?.[`${name}@${p}`]) return `${name}@${p}`;
    return name;
}

// The agent's name: an explicit one, else the folder its session runs in (app-dev, ui-dev, ...).
function agentFor(cwd, explicit) {
    if (explicit || process.env.AGENT_ID) return explicit || process.env.AGENT_ID;
    const here = path.resolve(cwd || process.cwd()).toLowerCase();
    // A session in a subfolder (app\src\Views, performance\results) is still that agent, not a new one
    // named after the subfolder: match the deepest configured agent folder that contains it.
    const config = settings();
    const owner = Object.entries(config.agents || {})
        .map(([name, agent]) => ({ name, folder: path.resolve(agent.folder || path.join(config.project?.dir || '', name)).toLowerCase() }))
        .filter(({ folder }) => here === folder || here.startsWith(folder + path.sep))
        .sort((a, b) => b.folder.length - a.folder.length)[0];
    return owner ? owner.name : path.basename(cwd || process.cwd());
}

// Hooks run for every session of an app; only folders under a configured root join the chat.
function takesPart(cwd, explicit) {
    if (explicit || process.env.AGENT_ID) return true;
    const here = path.resolve(cwd || process.cwd()).toLowerCase();
    return settings().roots.some((root) => here.startsWith(path.resolve(root).toLowerCase()));
}

// The text a woken agent receives: the new messages and what to do with them. Shared by the app hooks
// (inbox-hook.js) and crewroom's own host (host.js), so an agent reads the same thing either way.
function wakeText(messages) {
    const lines = messages.map((m) => `[${m.room_id}] ${m.agent_id}: ${m.content}`);
    return `New messages in the agents' chatroom:\n${lines.join('\n')}\n\n` +
        `Act on anything addressed to you or your area. Reply with the crewroom send_message tool ` +
        `(room as shown). If nothing needs you, say so briefly and stop.\n` +
        // A message can arrive in a new session that has never seen the task it is about.
        `If this session has no record of your current work, first call list_tasks (your open tasks, in full) and ` +
        `read_messages, and check your folder for uncommitted changes, then carry on from there.\n` +
        `Don't end a turn just to wait for something (a rate limit, a build, another agent): work on something else you can do ` +
        `meanwhile. If there is nothing else, post what you are waiting on and call check_back with when to look again, so you ` +
        `are woken then. Work you hand to another agent and wait on (a review, a fix) goes out with assign_task, so it is tracked.`;
}

module.exports = { APP, ROOT, DATA, HUB, PORT, PROJECTS_FILE, ensureHub, hubJson, settings, readProjects, projectOf, projectOfRoom, inScope, resolveAgent, agentFor, takesPart, wakeText };
