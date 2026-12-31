// The shared chat hub: one process for every agent. It owns the message store, serves the
// oversight page, streams each new message to the MCP bridges (server.js), keeps an inbox per
// agent for the app hooks (inbox-hook.js), and shows a Windows notification for each message.
// Bridges and hooks start it on demand; running it by hand (`node hub.js`) works too.
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { settings, APP, DATA, PROJECTS_FILE, readProjects, projectOf, projectOfRoom, inScope, resolveAgent } = require('./hub-client');

const PORT = Number(process.env.CREWROOM_PORT) || 3000;
const db = new sqlite3.Database(path.join(DATA, 'crewroom.db'));
db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT,
        agent_id TEXT,
        content TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    // How far each agent has read, so a hook hands over each message once.
    db.run('CREATE TABLE IF NOT EXISTS inbox (agent_id TEXT PRIMARY KEY, last_id INTEGER NOT NULL)');
    // Display names for rooms. The room id never changes, so agents keep posting to the same place.
    db.run('CREATE TABLE IF NOT EXISTS rooms (room_id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    // Tasks handed out by the lead: who has what, and which files each open task touches.
    db.run(`CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, summary TEXT NOT NULL, files TEXT NOT NULL,
        room_id TEXT, assigned_by TEXT, status TEXT NOT NULL DEFAULT 'open', note TEXT,
        created DATETIME DEFAULT CURRENT_TIMESTAMP, finished DATETIME)`);
    // Builds a developer asked the owner to try before committing (see POST /try).
    db.run(`CREATE TABLE IF NOT EXISTS tries (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, message_id INTEGER, room_id TEXT,
        program TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    // Agent sessions crewroom hosts itself (host.js): one row per session, the engine's own id for resuming it.
    db.run(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, engine TEXT NOT NULL, engine_ref TEXT,
        folder TEXT, model TEXT, state TEXT, created DATETIME DEFAULT CURRENT_TIMESTAMP, updated DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    // A side chat is a session with a parent: a read-only fork of that session, gone when closed or when the host restarts.
    db.run('ALTER TABLE sessions ADD COLUMN parent TEXT', () => { /* already there */ });
    db.run('DELETE FROM sessions WHERE parent IS NOT NULL', () => { /* column just added */ });
    // What each busy stretch of a hosted session changed: two git tree ids in its folder and the files between them.
    db.run('CREATE TABLE IF NOT EXISTS turn_diffs (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, from_tree TEXT, to_tree TEXT, files TEXT, at INTEGER)');
    // Every decision that waits for the owner: a push, a build to try, a hosted session's permission ask. One row each,
    // kept after it is decided (who, when, how), and it survives a hub restart. /push and /tries read and write it.
    db.run(`CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, agent TEXT, session_id TEXT,
        message_id INTEGER, room_id TEXT, ref TEXT, payload TEXT, status TEXT NOT NULL DEFAULT 'pending', decided_by TEXT, decided_at DATETIME,
        note TEXT, created DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    // Who an agent is: the hub keeps only a hash of each agent's token. The host mints one per hosted session.
    // Check-backs: an agent waiting on something (a rate limit, a build, another agent) asks to be woken at a set time.
    db.run(`CREATE TABLE IF NOT EXISTS checkbacks (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, room_id TEXT, reason TEXT NOT NULL,
        due INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    db.run('CREATE TABLE IF NOT EXISTS agent_tokens (token_hash TEXT PRIMARY KEY, agent TEXT NOT NULL, source TEXT, issued DATETIME DEFAULT CURRENT_TIMESTAMP)');
});
const all = (sql, args) => new Promise((resolve, reject) => db.all(sql, args, (err, rows) => (err ? reject(err) : resolve(rows))));
const get = (sql, args) => new Promise((resolve, reject) => db.get(sql, args, (err, row) => (err ? reject(err) : resolve(row))));
const run = (sql, args) => new Promise((resolve, reject) => db.run(sql, args, function (err) { return err ? reject(err) : resolve(this); }));

async function addApproval(a) {
    const r = await run('INSERT INTO approvals (kind, agent, session_id, message_id, room_id, ref, payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [a.kind, a.agent || null, a.session_id || null, a.message_id || null, a.room_id || null, a.ref || null, a.payload ? JSON.stringify(a.payload) : null]);
    return r.lastID;
}
// Marks pending approvals matching `where` (kind plus ref or id) as decided.
async function decideApproval(where, status, decidedBy, note) {
    const keys = Object.keys(where);
    await run(`UPDATE approvals SET status = ?, decided_by = ?, decided_at = CURRENT_TIMESTAMP, note = ? WHERE status = 'pending' AND ${keys.map((k) => `${k} = ?`).join(' AND ')}`,
        [status, decidedBy || null, note || null, ...keys.map((k) => where[k])]);
}

// Agent tokens. A request carrying x-crewroom-agent is that agent, whatever its body says. Grace mode (the default)
// rewrites a body that claims another agent and logs it; "agent_tokens": "enforce" refuses it, and also refuses a
// tokenless request that claims a hosted agent (hosted agents always have one) or an outside agent the owner has
// issued a token to (on the page; the app gets it as CREWROOM_AGENT_TOKEN in its MCP server's env). Outside apps
// that were never given a token keep working in both modes.
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const tokenAgents = new Map();
const outsideAgents = new Set();     // agents holding an owner-issued token
db.all('SELECT token_hash, agent, source FROM agent_tokens', [], (err, rows) => { for (const r of rows || []) { tokenAgents.set(r.token_hash, r.agent); if (r.source === 'outside') outsideAgents.add(r.agent); } });
async function mintToken(agent, source) {
    const token = crypto.randomBytes(32).toString('hex');
    await run('DELETE FROM agent_tokens WHERE agent = ? AND source = ?', [agent, source]);
    for (const [hash, who] of tokenAgents) if (who === agent) tokenAgents.delete(hash);
    const rows = await all('SELECT token_hash FROM agent_tokens WHERE agent = ?', [agent]);
    for (const r of rows) tokenAgents.set(r.token_hash, agent);
    await run('INSERT INTO agent_tokens (token_hash, agent, source) VALUES (?, ?, ?)', [tokenHash(token), agent, source]);
    tokenAgents.set(tokenHash(token), agent);
    if (source === 'outside') outsideAgents.add(agent);
    return token;
}

const app = express();
app.use(express.json());

// Only this machine's own pages and tools: a request must name the hub's own address (so a web page
// that rebinds a DNS name to 127.0.0.1 is refused), and a browser request that changes something must
// come from the hub's own page. Agents' bridges and hooks send no Origin and pass.
const PORT_STR = String(Number(process.env.CREWROOM_PORT) || 3000);
const OWN_HOSTS = new Set([`127.0.0.1:${PORT_STR}`, `localhost:${PORT_STR}`]);
app.use((req, res, next) => {
    if (!OWN_HOSTS.has(String(req.headers.host || '').toLowerCase())) return res.status(403).json({ error: 'wrong host' });
    const origin = req.headers.origin;
    if (req.method !== 'GET' && req.method !== 'HEAD' && origin && !OWN_HOSTS.has(origin.replace(/^https?:\/\//, '').toLowerCase())) {
        return res.status(403).json({ error: 'requests from other sites are refused' });
    }
    next();
});

// Which body field names the agent acting, per write route.
function actorField(req) {
    if (req.method !== 'POST') return null;
    if (/^\/chat\/[^/]+$/.test(req.path) || req.path === '/push/request') return 'agent_id';
    if (req.path === '/try' || req.path === '/checkbacks' || /^\/tasks\/\d+\/done$/.test(req.path)) return 'agent';
    if (req.path === '/tasks') return 'assigned_by';
    if (/^\/tasks\/\d+\/reassign$/.test(req.path)) return 'by';
    return null;
}
const tokenMode = () => (settings().agent_tokens === 'enforce' ? 'enforce' : 'grace');
app.use((req, res, next) => {
    const raw = req.headers['x-crewroom-agent'];
    req.tokenAgent = raw ? tokenAgents.get(tokenHash(raw)) || null : null;
    if (raw && !req.tokenAgent) {
        hubLog(`unknown agent token on ${req.method} ${req.path}`);
        if (tokenMode() === 'enforce') return res.status(401).json({ error: 'unknown agent token' });
    }
    const field = actorField(req);
    const claimed = field && req.body ? req.body[field] : null;
    if (req.tokenAgent && field && req.body) {
        if (claimed && claimed !== req.tokenAgent) {
            hubLog(`${req.tokenAgent}'s token on ${req.method} ${req.path} claimed to be ${claimed}${tokenMode() === 'enforce' ? '; refused' : '; posted as ' + req.tokenAgent}`);
            if (tokenMode() === 'enforce') return res.status(403).json({ error: `this token belongs to ${req.tokenAgent}, not ${claimed}` });
        }
        req.body[field] = req.tokenAgent;
    } else if (!req.tokenAgent && claimed && (settings().agents?.[claimed]?.host?.engine || outsideAgents.has(claimed))) {
        hubLog(`${req.method} ${req.path} claimed ${claimed} without its token${tokenMode() === 'enforce' ? '; refused' : ''}`);
        if (tokenMode() === 'enforce') return res.status(403).json({ error: `${claimed} has an agent token; requests acting as it must carry it` });
    }
    next();
});

// Decisions (push, try, a hosted session's permission asks and input) are made by the owner on the page,
// never by an agent. The hub makes a random owner token at start and keeps it in memory only. The page gets it
// as a cookie by entering a 6-digit code that the hub shows in a Windows notification, so an agent that can
// reach the hub over HTTP still can't click Approve for itself. ("owner_lock": false in agents.json turns
// this off.) Anything running as the same Windows user could still read the browser's cookies; this stops
// the easy path, it is not a sandbox.
const OWNER_TOKEN = crypto.randomBytes(32).toString('hex');
let unlockCode = null;
const ownerLock = () => settings().owner_lock !== false;
const ownerCookie = (req) => (/(?:^|;\s*)crewroom_owner=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1];
const isOwner = (req) => !ownerLock() || ownerCookie(req) === OWNER_TOKEN;
function requireOwner(req, res, next) {
    if (isOwner(req)) return next();
    hubLog(`owner check refused ${req.method} ${req.path}: ${ownerCookie(req) ? 'cookie sent but stale (hub restarted since unlock?)' : 'no cookie sent'}`);
    res.status(401).json({ error: 'Decisions are locked. Use Unlock on the page and enter the code from the notification.', locked: true });
}
app.get('/owner', (req, res) => res.json({ lock: ownerLock(), unlocked: isOwner(req) }));
app.post('/owner/code', (req, res) => {
    if (!ownerLock()) return res.json({ shown: 'none' });
    // One code at a time, reused while it is valid: asking again shows the same code instead of voiding it.
    if (!unlockCode || Date.now() - unlockCode.at > 2 * 60 * 1000) unlockCode = { code: String(crypto.randomInt(0, 1000000)).padStart(6, '0'), at: Date.now(), tries: 0 };
    const shown = toast('Crewroom unlock code', `${unlockCode.code}  (valid for 2 minutes)`);
    if (!shown) console.error(`Crewroom unlock code: ${unlockCode.code}`);
    res.json({ shown: shown ? 'notification' : 'hub console' });
});
app.post('/owner/unlock', (req, res) => {
    const code = String((req.body || {}).code || '').trim();
    if (!unlockCode || Date.now() - unlockCode.at > 2 * 60 * 1000) { unlockCode = null; return res.status(409).json({ error: 'no code is waiting; ask for a new one' }); }
    unlockCode.tries++;
    const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(unlockCode.code));
    if (!ok) {
        hubLog(`unlock: wrong code (try ${unlockCode.tries} of 5)`);
        if (unlockCode.tries >= 5) unlockCode = null;
        return res.status(403).json({ error: unlockCode ? 'wrong code' : 'wrong code 5 times; ask for a new one' });
    }
    unlockCode = null;
    hubLog(`unlock: code accepted, cookie set (page host ${req.headers.host})`);
    res.set('Set-Cookie', `crewroom_owner=${OWNER_TOKEN}; HttpOnly; SameSite=Strict; Path=/`);
    res.json({ unlocked: true });
});
app.use(express.static(path.join(APP, 'public')));

// Images pasted or dropped on the page. Each is saved once under data/uploads and the message refers to
// it as "[image] <full path>", so agents open it with their own file tools and it is routed like any
// other message: by whom the text names.
const UPLOADS = path.join(DATA, 'uploads');
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' };
app.use('/uploads', express.static(UPLOADS));
app.post('/upload', express.raw({ type: Object.keys(IMAGE_TYPES), limit: '25mb' }), (req, res) => {
    const ext = IMAGE_TYPES[req.headers['content-type']];
    if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'send one png, jpeg, gif, webp or bmp image' });
    const fs = require('fs');
    fs.mkdirSync(UPLOADS, { recursive: true });
    const name = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${uuidv4().slice(0, 8)}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS, name), req.body);
    res.json({ file: path.join(UPLOADS, name), url: `/uploads/${name}` });
});

// Live feed: every bridge and page holds one of these open.
const listeners = new Set();
// Hooks waiting for a message: resolved when one arrives from someone else.
const waiters = new Set();
function broadcast(message) {
    const frame = `data: ${JSON.stringify(message)}\n\n`;
    for (const res of listeners) res.write(frame);
    for (const waiter of [...waiters]) waiter(message);
    notifyDesktop(message);
    checkPause(message).catch((err) => hubLog(`pause check failed: ${err.message}`));
}

// A Windows toast for the person overseeing the agents. The text goes through environment
// variables, never the command line, so nothing in a message can run as a command.
function hubLog(line) {
    try { require('fs').appendFileSync(path.join(DATA, 'hub.log'), `${new Date().toISOString()} ${line}\n`); } catch { /* logging must never break the hub */ }
}

// The hub usually runs detached with its console thrown away, so a crash would leave no trace: write it to hub.log.
// An uncaught exception still ends the hub (its state can't be trusted), and the next MCP call starts a new one.
// A stray rejected promise is only logged, so one bad request can't take the room down.
process.on('uncaughtException', (err) => {
    hubLog(`hub crashed (pid ${process.pid}): ${err && err.stack || err}`);
    process.exit(1);
});
process.on('unhandledRejection', (err) => hubLog(`unhandled rejection (hub kept running): ${err && err.stack || err}`));

function notifyDesktop(message) {
    if (people().includes(message.agent_id)) return;
    const body = message.content.length > 200 ? message.content.slice(0, 197) + '...' : message.content;
    toast(`${message.agent_id} in ${message.room_id}`, body);
}

// Shows a Windows notification; false where there is none (another OS, or CREWROOM_TOASTS=off).
function toast(title, body) {
    if (process.platform !== 'win32' || process.env.CREWROOM_TOASTS === 'off') return false;
    const script = `
$ErrorActionPreference = 'Stop'
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$e = [Security.SecurityElement]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$($e::Escape($env:IM_TITLE))</text><text>$($e::Escape($env:IM_BODY))</text></binding></visual></toast>")
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
        env: { ...process.env, IM_TITLE: title, IM_BODY: body }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    // The hub runs detached with nowhere to print, so a toast that fails says why in hub.log.
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('error', (err) => hubLog(`toast could not start: ${err.message}`));
    child.on('exit', (code) => { if (code !== 0) hubLog(`toast failed (exit ${code}): ${errors.trim()}`); });
    return true;
}

// Who is waiting on their inbox right now: an agent listed here is listening and will be woken.
// Checking costs no agent anything, unlike posting a test message.
const listening = new Map();
// Who is working: an agent is working from the moment the hub hands it messages (or a Claude
// session starts a turn, when its prompt hook checks in with wait=0) until it comes back to listen.
// Kept for at most two hours, in case an agent is closed mid-turn.
const working = new Map();
const WORK_LIMIT = 2 * 60 * 60 * 1000;
const isWorking = (agent) => working.has(agent) && Date.now() - working.get(agent) < WORK_LIMIT;
// What the page needs to know about this install.
app.get('/config', (req, res) => res.json({
    owner: owner(), default_room: defaultRoom(), push: Boolean(release()), projects_dir: projectsDir(),
    // The agent that builds releases, for the page's Build button (only when a build command is configured).
    builder: release()?.build_command ? Object.keys(settings().agents || {}).find((name) => settings().agents[name].can_push) || null : null,
}));

// The safeguard against agents talking among themselves without end: once "pause_after_messages" agent
// messages (default 30; 0 turns it off) arrive within "pause_window_minutes" (default 20; 0 means since the
// owner last wrote, however long ago) with no post from the owner, no agent is woken until the owner posts
// again. A steady trickle over a working day never trips it; a burst does. Once tripped it stays paused
// until the owner posts, even after the burst ends: the hub's notice in the log marks it, so a restart
// keeps it. It counts across all rooms and ignores the hub's own notices.
const PAUSE_NOTICE = 'all agents are paused';
const pauseLimit = () => { const n = Number(settings().pause_after_messages ?? 30); return Number.isFinite(n) && n > 0 ? n : 0; };
const pauseWindow = () => { const n = Number(settings().pause_window_minutes ?? 20); return Number.isFinite(n) && n > 0 ? n : 0; };
async function pauseState() {
    const limit = pauseLimit();
    const window = pauseWindow();
    if (!limit) return { paused: false, count: 0, limit: 0, window };
    const marks = people().map(() => '?').join(', ');
    const sinceOwner = `id > (SELECT COALESCE(MAX(id), 0) FROM messages WHERE agent_id IN (${marks}))`;
    const recent = window ? ` AND timestamp >= datetime('now', '-${window} minutes')` : '';
    const row = await get(`SELECT COUNT(*) AS n FROM messages WHERE agent_id NOT IN (${marks}, 'hub') AND ${sinceOwner}${recent}`, [...people(), ...people()]);
    const latched = await get(`SELECT 1 AS yes FROM messages WHERE agent_id = 'hub' AND content LIKE ? AND ${sinceOwner} LIMIT 1`, [`%${PAUSE_NOTICE}%`, ...people()]);
    return { paused: Boolean(latched) || row.n >= limit, latched: Boolean(latched), count: row.n, limit, window };
}
// Tell the owner once, the moment the limit is reached.
async function checkPause(message) {
    if (people().includes(message.agent_id) || message.agent_id === 'hub') return;
    const state = await pauseState();
    if (state.latched || state.count < state.limit || !state.limit) return;
    const span = state.window ? ` in the last ${state.window} minutes` : '';
    await postAs('hub', message.room_id, `${owner()}: ${state.count} messages${span} without you, so ${PAUSE_NOTICE} and won't be woken until you post. Reply to resume.`);
}
app.get('/pause', async (req, res) => {
    try { res.json(await pauseState()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/health', (req, res) => res.json({ ok: true, listeners: listeners.size, waiting: waiters.size }));
app.get('/listening', (req, res) => res.json({ agents: [...listening.keys()].sort() }));

// The roster: every agent the hub knows, whether it is listening, and how many messages meant for it
// it has not picked up yet. A message waiting for an agent with no session is visible here, not lost.
app.get('/agents', async (req, res) => {
    try {
        const rows = await all('SELECT agent_id, last_id FROM inbox ORDER BY agent_id', []);
        const agents = [];
        for (const row of rows) {
            const unread = await all('SELECT * FROM messages WHERE id > ? AND agent_id <> ?', [row.last_id, row.agent_id]);
            let waiting = 0;
            const isFor = await matcherFor(row.agent_id);
            for (const message of unread) if (isFor(message)) waiting++;
            const busy = !listening.has(row.agent_id) && isWorking(row.agent_id);
            const open = (await get(`SELECT COUNT(*) AS n FROM tasks WHERE agent = ? AND status = 'open'`, [row.agent_id])).n;
            agents.push({ agent: row.agent_id, listening: listening.has(row.agent_id), working: busy, working_since: busy ? working.get(row.agent_id) : null, waiting, open_tasks: open });
        }
        res.json({ agents });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(': connected\n\n');
    listeners.add(res);
    // A comment line now and then keeps idle connections from being dropped.
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(keepAlive); listeners.delete(res); });
});

app.post('/create-room', (req, res) => {
    const roomId = uuidv4();
    res.json({ room_id: roomId, instruction: `Agents can join using room ID: ${roomId}` });
});

// Every room that has a name or a message, newest activity first.
app.get('/rooms', async (req, res) => {
    try {
        res.json({ rooms: await all(`SELECT ids.room_id, COALESCE(r.name, ids.room_id) AS name, COUNT(m.id) AS messages, MAX(m.id) AS last_id
            FROM (SELECT room_id FROM rooms UNION SELECT room_id FROM messages) ids
            LEFT JOIN rooms r ON r.room_id = ids.room_id LEFT JOIN messages m ON m.room_id = ids.room_id
            GROUP BY ids.room_id ORDER BY last_id IS NULL, last_id DESC`, []) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// A new room, one per project: its id is the name in lower case with dashes, e.g. "my-project".
app.post('/rooms', async (req, res) => {
    const name = String((req.body || {}).name || '').trim();
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!id) return res.status(400).json({ error: 'name is required' });
    try {
        if (await get('SELECT 1 FROM rooms WHERE room_id = ? UNION SELECT 1 FROM messages WHERE room_id = ?', [id, id])) return res.status(409).json({ error: `room "${id}" already exists` });
        await run('INSERT INTO rooms (room_id, name) VALUES (?, ?)', [id, name]);
        res.json({ room_id: id, name });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Renames only the display name.
app.patch('/rooms/:roomId', async (req, res) => {
    const name = String((req.body || {}).name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    try {
        await run('INSERT INTO rooms (room_id, name) VALUES (?, ?) ON CONFLICT(room_id) DO UPDATE SET name = excluded.name', [req.params.roomId, name]);
        res.json({ room_id: req.params.roomId, name });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/chat/:roomId', async (req, res) => {
    const { agent_id, content } = req.body || {};
    if (!agent_id || !content) return res.status(400).json({ error: 'agent_id and content are required' });
    try {
        const inserted = await run('INSERT INTO messages (room_id, agent_id, content) VALUES (?, ?, ?)', [req.params.roomId, agent_id, content]);
        const row = await get('SELECT * FROM messages WHERE id = ?', [inserted.lastID]);
        broadcast(row);
        res.json({ status: 'delivered', message_id: row.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/chat/:roomId', async (req, res) => {
    const after = parseInt(req.query.last_msg_id, 10) || 0;
    // ?tail=N: only the newest N, still oldest first, for a first look at a long room.
    const tail = Math.min(Math.max(parseInt(req.query.tail, 10) || 0, 0), 500);
    const sql = tail
        ? 'SELECT * FROM (SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC'
        : 'SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC';
    try { res.json({ new_messages: await all(sql, tail ? [req.params.roomId, after, tail] : [req.params.roomId, after]) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// Pushing is approved by a click on the page, not by chat text: an agent asks (POST /push/request),
// the question shows a Push button, and only that click runs the configured push command
// (agents.json "release": { "repo_dir", "push_command" }). Without that section there is no push. The hub checks
// that main has not moved since the question and that it is under two hours old. No AI interprets
// the approval. (Anything on this machine can reach the hub, so this guards intent, not a hostile
// local process, which could run git itself.)
const release = () => settings().release || null;
const owner = () => settings().owner || 'owner';
const defaultRoom = () => settings().default_room || 'general';
const people = () => [owner(), 'Human'];
// Where an agent's posts go when it names no room: its project's room, else the default room.
const roomFor = (agent) => settings().agents?.[agent]?.room || defaultRoom();
// How an agent is named in its own room's messages: codex@game is plain codex in the game room.
const said = (agent) => settings().agents?.[agent]?.short || agent;
let pushing = false;
// The open push question, from the approvals table (so it survives a hub restart), in the shape the page knows.
async function pendingPush() {
    const row = await get(`SELECT * FROM approvals WHERE kind = 'push' AND status = 'pending' ORDER BY id DESC LIMIT 1`, []);
    if (!row) return null;
    const p = JSON.parse(row.payload || '{}');
    return { approval: row.id, id: row.message_id, room: row.room_id, agent: row.agent, head: p.head, at: Date.parse(row.created + 'Z') };
}
const mainHead = () => require('child_process').execFileSync('git', ['-C', release().repo_dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
async function postAs(agent, room, content) {
    const inserted = await run('INSERT INTO messages (room_id, agent_id, content) VALUES (?, ?, ?)', [room, agent, content]);
    const row = await get('SELECT * FROM messages WHERE id = ?', [inserted.lastID]);
    broadcast(row);
    return row;
}

app.post('/push/request', async (req, res) => {
    const { agent_id, room, summary } = req.body || {};
    if (!agent_id || !summary) return res.status(400).json({ error: 'agent_id and summary are required' });
    if (!release()) return res.status(404).json({ error: 'pushing is not configured (agents.json has no "release" section)' });
    try {
        const row = await postAs(agent_id, room || defaultRoom(), `${owner()}: ready to push.\n${summary}\nUse the Push to GitHub button on this message to approve.`);
        await decideApproval({ kind: 'push' }, 'replaced', 'hub', 'a newer push question replaced it');
        await addApproval({ kind: 'push', agent: agent_id, message_id: row.id, room_id: row.room_id, payload: { head: mainHead(), summary } });
        res.json({ status: 'asked', message_id: row.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/push', async (req, res) => res.json({ pending: await pendingPush(), pushing }));

app.post('/push/decline', requireOwner, async (req, res) => {
    const pending = await pendingPush();
    if (!pending) return res.json({ status: 'nothing pending' });
    const { room, agent } = pending;
    await decideApproval({ id: pending.approval }, 'declined', owner());
    await postAs('hub', room, `${agent}: ${owner()} declined the push on the page. Don't push; ask again when there is something new.`);
    res.json({ status: 'declined' });
});

app.post('/push/approve', requireOwner, async (req, res) => {
    const id = Number((req.body || {}).id);
    if (pushing) return res.status(409).json({ error: 'a push is already running' });
    const pending = await pendingPush();
    if (!pending || pending.id !== id) return res.status(409).json({ error: 'that push question is no longer pending; ask the agent to ask again' });
    const { room, agent, head, at } = pending;
    const expire = (note) => decideApproval({ id: pending.approval }, 'expired', 'hub', note);
    if (Date.now() - at > 2 * 60 * 60 * 1000) { await expire('over two hours old'); return res.status(409).json({ error: 'the question is over two hours old; ask the agent to ask again' }); }
    try { if (mainHead() !== head) { await expire('main changed'); return res.status(409).json({ error: 'main has changed since the question; ask the agent to ask again with the new summary' }); } }
    catch (err) { return res.status(500).json({ error: err.message }); }
    await decideApproval({ id: pending.approval }, 'approved', owner());
    pushing = true;
    res.json({ status: 'pushing' });
    await postAs('hub', room, `Push approved by ${owner()} on the page; pushing now.`);
    const [command, ...args] = release().push_command || ['git', 'push'];
    const child = spawn(command, args, { cwd: release().repo_dir, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', async (code) => {
        pushing = false;
        const lines = out.split(/\r?\n/).filter((line) => /^(DONE|STOPPED)|^\s{2}\S/.test(line)).slice(-15).join('\n');
        await postAs('hub', room, `${agent}: ${code === 0 ? 'push done' : `push failed (exit ${code})`}.\n${lines}`).catch(() => {});
    });
});

// Tasks. Files are compared case-insensitively with forward slashes; two open tasks for different
// agents may not share a file, so parallel work never edits the same file twice.
const normFile = (f) => String(f).trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
// Trying a change before it is committed: a developer builds in its own folder and asks (POST /try). The page
// shows Launch, Looks good and Needs changes on that message. Launch only ever starts the program at
// agents.json "project": { "try_path" } inside that developer's folder; the owner's answer goes back to the
// developer, so a feature is committed once, after the owner is happy with it.
const tryPath = () => settings().project?.try_path || null;
const agentFolder = (agent) => settings().agents?.[agent]?.folder || path.join(settings().project?.dir || '', agent);

app.post('/try', async (req, res) => {
    const { agent, summary, check, room } = req.body || {};
    if (!agent || !summary) return res.status(400).json({ error: 'agent and summary are required' });
    if (!tryPath()) return res.status(404).json({ error: 'trying builds is not configured (agents.json "project" has no "try_path")' });
    const program = path.join(agentFolder(agent), tryPath());
    if (!require('fs').existsSync(program)) return res.status(409).json({ error: `no build at ${program}. Build first, then ask again.` });
    try {
        // One open question per developer: a new build replaces the old one.
        await run(`UPDATE tries SET status = 'replaced' WHERE agent = ? AND status = 'open'`, [agent]);
        await decideApproval({ kind: 'try', agent }, 'replaced', 'hub', 'a newer build replaced it');
        const posted = await postAs(agent, room || defaultRoom(),
            `${owner()}: ${agent} has a build for you to try (not committed yet).\n${summary}${check ? `\nWhat to check: ${check}` : ''}\nUse Launch on this message, then Looks good or Needs changes.`);
        const inserted = await run('INSERT INTO tries (agent, message_id, room_id, program) VALUES (?, ?, ?, ?)', [agent, posted.id, posted.room_id, program]);
        await addApproval({ kind: 'try', agent, message_id: posted.id, room_id: posted.room_id, ref: String(inserted.lastID), payload: { program, summary, check: check || null } });
        res.json({ id: inserted.lastID, message_id: posted.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tries', async (req, res) => {
    try { res.json({ tries: await all(`SELECT id, agent, message_id, room_id, status FROM tries WHERE status = 'open' ORDER BY id DESC`, []) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

async function openTry(id) {
    const row = await get('SELECT * FROM tries WHERE id = ?', [id]);
    if (!row) throw Object.assign(new Error(`no try #${id}`), { status: 404 });
    if (row.status !== 'open') throw Object.assign(new Error(`try #${id} is ${row.status}; the developer has a newer build or it was answered`), { status: 409 });
    return row;
}

app.post('/tries/:id/launch', requireOwner, async (req, res) => {
    try {
        const row = await openTry(req.params.id);
        if (!require('fs').existsSync(row.program)) return res.status(409).json({ error: `the build is gone: ${row.program}` });
        const child = spawn(row.program, [], { cwd: path.dirname(row.program), detached: true, stdio: 'ignore' });
        // Wait for Windows to start it or refuse it (Smart App Control can block an unsigned build), so the page
        // can say which.
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
        child.unref();
        res.json({ status: 'launched', program: row.program });
    } catch (err) {
        hubLog(`try #${req.params.id} launch failed: ${err.message}`);
        res.status(err.status || 500).json({ error: err.status ? err.message : `Windows did not start the build: ${err.message}` });
    }
});

app.post('/tries/:id/approve', requireOwner, async (req, res) => {
    try {
        const row = await openTry(req.params.id);
        await run(`UPDATE tries SET status = 'approved' WHERE id = ?`, [row.id]);
        await decideApproval({ kind: 'try', ref: String(row.id) }, 'approved', owner());
        await postAs(owner(), row.room_id || defaultRoom(), `${row.agent}: looks good (try #${row.id}). Commit it, run the ready check, and add it to Ready for QE.`);
        res.json({ status: 'approved' });
    } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

app.post('/tries/:id/changes', requireOwner, async (req, res) => {
    const note = String((req.body || {}).note || '').trim();
    if (!note) return res.status(400).json({ error: 'say what needs changing' });
    try {
        const row = await openTry(req.params.id);
        await run(`UPDATE tries SET status = 'changes' WHERE id = ?`, [row.id]);
        await decideApproval({ kind: 'try', ref: String(row.id) }, 'changes', owner(), note);
        await postAs(owner(), row.room_id || defaultRoom(), `${row.agent}: needs changes (try #${row.id}): ${note}\nKeep it uncommitted, fix it, rebuild, and ask again with ask_to_try.`);
        res.json({ status: 'changes' });
    } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

const taskRow = (t) => ({ ...t, files: JSON.parse(t.files) });

// Who holds a file: an open task of another agent that lists it. Task files are relative to the project, so an
// absolute path matches when it ends with one ("C:/x/codex/site-local/a.ps1" matches "site-local/a.ps1").
async function lockHolder(file, agent) {
    const want = normFile(file);
    // Only within one project: two projects may well both have an index.html.
    const rows = (await all(`SELECT * FROM tasks WHERE status = 'open' AND agent <> ?`, [agent || ''])).map(taskRow).filter((t) => projectOf(t.agent) === projectOf(agent || ''));
    for (const t of rows) for (const f of t.files) { const n = normFile(f); if (n && (want === n || want.endsWith('/' + n))) return { task: t.id, agent: t.agent, file: f }; }
    return null;
}
app.get('/locks', async (req, res) => {
    if (!req.query.path) return res.status(400).json({ error: 'path is required' });
    try { res.json({ held_by: await lockHolder(req.query.path, req.query.agent || req.tokenAgent) }); } catch (err) { res.status(500).json({ error: err.message }); }
});

// The owner issues an outside app its agent token. Shown once; only the hash is kept. Issuing again replaces it.
app.post('/agents/:agent/token', requireOwner, async (req, res) => {
    const agent = String(req.params.agent || '').trim();
    if (!/^[\w.-]{1,64}$/.test(agent)) return res.status(400).json({ error: 'agent names are letters, digits, dot, dash and underscore' });
    if (settings().agents?.[agent]?.host?.engine) return res.status(400).json({ error: `${agent} is hosted; crewroom gives it a token itself` });
    try {
        const token = await mintToken(agent, 'outside');
        hubLog(`owner issued an agent token for ${agent}`);
        res.json({ agent, token, mode: tokenMode() });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/agent-tokens', async (req, res) => {
    try { res.json({ mode: tokenMode(), tokens: await all('SELECT agent, source, issued FROM agent_tokens ORDER BY agent', []) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/approvals', async (req, res) => {
    try {
        const status = req.query.status === 'all' ? null : 'pending';
        const rows = await all(`SELECT * FROM approvals ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT 200`, status ? [status] : []);
        res.json({ approvals: rows.map((r) => ({ ...r, payload: r.payload ? JSON.parse(r.payload) : null })) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tasks', async (req, res) => {
    try {
        const status = req.query.status === 'all' ? null : 'open';
        const rows = await all(`SELECT * FROM tasks ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT 200`, status ? [status] : []);
        res.json({ tasks: rows.map(taskRow) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/tasks', async (req, res) => {
    const { summary, files, assigned_by, room } = req.body || {};
    const agent = req.body?.agent ? resolveAgent(req.body.agent, assigned_by) : null;
    if (!agent || !summary || !Array.isArray(files)) return res.status(400).json({ error: 'agent, summary and files (a list; may be empty) are required' });
    try {
        const wanted = new Set(files.map(normFile).filter(Boolean));
        const others = (await all(`SELECT * FROM tasks WHERE status = 'open' AND agent <> ?`, [agent])).filter((t) => projectOf(t.agent) === projectOf(agent));
        const clashes = others.map(taskRow).map((t) => ({ t, shared: t.files.filter((f) => wanted.has(normFile(f))) })).filter((c) => c.shared.length);
        if (clashes.length) {
            return res.status(409).json({ error: 'files already in an open task: ' + clashes.map((c) => `#${c.t.id} (${c.t.agent}): ${c.shared.join(', ')}`).join('; ') +
                '. Give this task to that agent, wait for it to finish, or split the work so the files do not overlap.' });
        }
        const inserted = await run('INSERT INTO tasks (agent, summary, files, room_id, assigned_by) VALUES (?, ?, ?, ?, ?)',
            [agent, summary, JSON.stringify([...wanted]), room || roomFor(agent), assigned_by || null]);
        const fileList = wanted.size ? `\nFiles: ${[...wanted].join(', ')}` : '';
        const posted = await postAs(assigned_by || 'hub', room || roomFor(agent),
            `${said(agent)}: task #${inserted.lastID}: ${summary}${fileList}\nWhen it is finished (or blocked), call done_task with #${inserted.lastID} and a one-line note.`);
        res.json({ id: inserted.lastID, message_id: posted.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/tasks/:id/done', async (req, res) => {
    const { agent, note, blocked } = req.body || {};
    try {
        const task = await get('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
        if (!task) return res.status(404).json({ error: `no task #${req.params.id}` });
        if (task.status !== 'open') return res.status(409).json({ error: `task #${task.id} is already ${task.status}` });
        if (agent && agent !== task.agent) return res.status(403).json({ error: `task #${task.id} belongs to ${task.agent}` });
        const status = blocked ? 'blocked' : 'done';
        await run(`UPDATE tasks SET status = ?, note = ?, finished = CURRENT_TIMESTAMP WHERE id = ?`, [status, note || null, task.id]);
        const to = task.assigned_by && task.assigned_by !== task.agent ? task.assigned_by : owner();
        await postAs(task.agent, task.room_id || defaultRoom(), `${said(to)}: task #${task.id} ${status}${note ? `: ${note}` : '.'}`);
        res.json({ id: task.id, status });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Moving an open task to another agent, keeping its number and files. Refused if another agent (not the old
// or new owner) has one of its files open. Both agents are told in one message.
app.post('/tasks/:id/reassign', async (req, res) => {
    const { by, note } = req.body || {};
    const agent = req.body?.agent ? resolveAgent(req.body.agent, by) : null;
    if (!agent) return res.status(400).json({ error: 'agent is required' });
    try {
        const task = await get('SELECT * FROM tasks WHERE id = ?', [req.params.id]);
        if (!task) return res.status(404).json({ error: `no task #${req.params.id}` });
        if (task.status !== 'open') return res.status(409).json({ error: `task #${task.id} is already ${task.status}` });
        if (task.agent === agent) return res.status(409).json({ error: `task #${task.id} already belongs to ${agent}` });
        const files = JSON.parse(task.files);
        const wanted = new Set(files.map(normFile));
        if (projectOf(agent) !== projectOf(task.agent)) return res.status(409).json({ error: `${agent} is not on the same project as task #${task.id}` });
        const others = (await all(`SELECT * FROM tasks WHERE status = 'open' AND id <> ? AND agent <> ?`, [task.id, agent])).filter((t) => projectOf(t.agent) === projectOf(agent));
        const clashes = others.map(taskRow).map((t) => ({ t, shared: t.files.filter((f) => wanted.has(normFile(f))) })).filter((c) => c.shared.length);
        if (clashes.length) {
            return res.status(409).json({ error: 'files also in another open task: ' + clashes.map((c) => `#${c.t.id} (${c.t.agent}): ${c.shared.join(', ')}`).join('; ') +
                `. ${agent} would clash with that work; finish or move it first.` });
        }
        await run('UPDATE tasks SET agent = ? WHERE id = ?', [agent, task.id]);
        const fileList = files.length ? `\nFiles: ${files.join(', ')}` : '';
        const posted = await postAs(by || 'hub', task.room_id || defaultRoom(),
            `${said(agent)}, ${said(task.agent)}: task #${task.id} moves from ${said(task.agent)} to ${said(agent)}${note ? ` (${note})` : ''}. ${said(task.agent)}: stop work on it and leave those files. ` +
            `${said(agent)}: it's yours now: ${task.summary}${fileList}\nWhen it is finished (or blocked), call done_task with #${task.id} and a one-line note.`);
        res.json({ id: task.id, from: task.agent, to: agent, message_id: posted.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Projects made on the page. New project makes a git repository with one worktree per agent (the lead works in
// main, everyone else on a branch of their own name), a room, and the agents' entries in projects.json; the host
// then starts the hosted ones. Only the owner, and only into a folder that does not exist yet. With repo set it
// uses a repository that already exists instead: every agent, the lead too, gets a worktree on a new branch of its
// own name from the repo's current commit, so the owner's checkout and its branches are never touched; the lead
// merges into its branch and the owner merges that into main. A room that exists and no project owns is taken over.
const ENGINE_NAMES = ['claude', 'codex', 'cursor', 'antigravity', 'copilot'];
const projectsDir = () => path.resolve(settings().projects_dir || path.dirname(APP));
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const LEAD_ROLE = 'Lead. Turns the owner\'s requests into tasks and spreads them across the team (assign_task, listing the files each touches), answers questions, and merges finished branches into main (git merge <branch> in your folder) once they work. Agents never push.';
const DEV_ROLE = 'Developer. Works on the tasks the lead assigns, in your own folder on your own branch; commit there when a task is finished and say so with done_task. Agents never push.';
const LEAD_ROLE_REPO = (branch) => `Lead. Turns the owner's requests into tasks and spreads them across the team (assign_task, listing the files each touches), answers questions, and merges finished branches into your own branch ${branch} (git merge <branch> in your folder) once they work. The owner merges ${branch} into main. Agents never push.`;
const QA_ROLE = 'Reviewer. Checks each finished branch before the lead merges it: it runs, it does what the task asked, nothing else broke. Report findings to the lead and the developer.';
const gitRun = (cwd, args) => new Promise((resolve, reject) => {
    require('child_process').execFile('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000 },
        (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]}: ${(stderr || err.message).trim()}`)) : resolve(stdout)));
});
app.get('/projects', (req, res) => {
    const projects = readProjects();
    res.json({ projects_dir: projectsDir(), engines: ENGINE_NAMES, projects: Object.entries(projects).map(([id, p]) => ({ id, ...p })) });
});
let creatingProject = false;
app.post('/projects', requireOwner, async (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 31);
    if (!name || !NAME_RE.test(id)) return res.status(400).json({ error: 'a project name with at least one letter or digit is required' });
    const fs = require('fs');
    const dir = path.resolve(String(body.folder || '').trim() || path.join(projectsDir(), id));
    const list = Array.isArray(body.agents) ? body.agents : [];
    const agents = [];
    for (const a of list) {
        const short = String(a.name || '').trim().toLowerCase();
        if (!NAME_RE.test(short)) return res.status(400).json({ error: `agent names are lower-case letters, digits and dashes: "${a.name}"` });
        if (short === 'main') return res.status(400).json({ error: '"main" is the lead\'s folder; pick another agent name' });
        if (agents.some((x) => x.short === short)) return res.status(400).json({ error: `two agents are called ${short}` });
        if (!ENGINE_NAMES.includes(a.engine)) return res.status(400).json({ error: `unknown engine "${a.engine}" for ${short}` });
        agents.push({ short, engine: a.engine, model: String(a.model || '').trim() || null, role: String(a.role || '').trim(), lead: Boolean(a.lead) });
    }
    if (!agents.length) return res.status(400).json({ error: 'add at least one agent' });
    if (agents.filter((a) => a.lead).length > 1) return res.status(400).json({ error: 'only one agent can be the lead' });
    if (!agents.some((a) => a.lead)) agents[0].lead = true;
    const projects = readProjects();
    if (projects[id]) return res.status(409).json({ error: `there is already a project "${id}"` });
    if (fs.existsSync(dir)) return res.status(409).json({ error: `${dir} already exists; pick a new folder` });
    if (Object.values(projects).some((p) => (p.room || '') === id)) return res.status(409).json({ error: `the room "${id}" belongs to another project` });
    // An existing repository: its top folder, and none of the agents' branches may exist in it yet.
    let repo = null;
    if (String(body.repo || '').trim()) {
        const asked = path.resolve(String(body.repo).trim());
        if (!fs.existsSync(asked)) return res.status(400).json({ error: `${asked} does not exist` });
        try { repo = path.resolve((await gitRun(asked, ['rev-parse', '--show-toplevel'])).trim()); } catch { return res.status(400).json({ error: `${asked} is not a git repository` }); }
        try { await gitRun(repo, ['rev-parse', '--verify', 'HEAD']); } catch { return res.status(400).json({ error: `${repo} has no commits yet` }); }
        const inside = path.relative(repo, dir);
        if (!inside.startsWith('..') && !path.isAbsolute(inside)) return res.status(400).json({ error: 'pick a folder outside the repository for the worktrees' });
        for (const a of agents) {
            const taken = await gitRun(repo, ['branch', '--list', a.short]).catch(() => '');
            if (taken.trim()) return res.status(409).json({ error: `the repository already has a branch "${a.short}"; rename that agent` });
        }
    }
    if (creatingProject) return res.status(409).json({ error: 'another project is being created; try again in a moment' });
    creatingProject = true;
    let made = false;
    const worktrees = [];
    try {
        const roomExists = await get('SELECT 1 FROM rooms WHERE room_id = ? UNION SELECT 1 FROM messages WHERE room_id = ?', [id, id]);
        const about = String(body.description || '').trim();
        const mainDir = repo ? null : path.join(dir, 'main');
        fs.mkdirSync(mainDir || dir, { recursive: true });
        made = true;
        let base = null;
        if (repo) {
            base = (await gitRun(repo, ['rev-parse', 'HEAD'])).trim();
        } else {
            await gitRun(mainDir, ['init', '-b', 'main']);
            fs.writeFileSync(path.join(mainDir, 'README.md'), `# ${name}\n${about ? `\n${about}\n` : ''}`);
            await gitRun(mainDir, ['add', 'README.md']);
            await gitRun(mainDir, ['commit', '-m', `Start ${name}`]);
        }
        const entry = { name, dir: dir.replace(/\\/g, '/'), room: id, description: about || null, ...(repo ? { repo: repo.replace(/\\/g, '/') } : {}), created: new Date().toISOString(), agents: {} };
        for (const a of agents) {
            let folder = mainDir;
            if (repo || !a.lead) {
                folder = path.join(dir, a.short);
                await gitRun(repo || mainDir, ['worktree', 'add', '-b', a.short, folder, ...(base ? [base] : [])]);
                worktrees.push({ short: a.short, folder });
            }
            const role = a.role || (a.lead ? (repo ? LEAD_ROLE_REPO(a.short) : LEAD_ROLE) : /^(qa|qe|review)/.test(a.short) ? QA_ROLE : DEV_ROLE);
            entry.agents[a.short] = {
                role, branch: a.lead && !repo ? 'main' : a.short, folder: folder.replace(/\\/g, '/'),
                ...(a.lead ? { can_assign: true } : { developer: !/^(qa|qe|review)/.test(a.short) }),
                host: { engine: a.engine, ...(a.model ? { model: a.model } : {}), ...(a.engine === 'claude' ? { permission_mode: 'bypassPermissions' } : {}) },
            };
        }
        const all = readProjects();
        all[id] = entry;
        fs.writeFileSync(PROJECTS_FILE, JSON.stringify({ projects: all }, null, 4) + '\n');
        if (!roomExists) await run('INSERT INTO rooms (room_id, name) VALUES (?, ?)', [id, name]);
        made = false;
        worktrees.length = 0;
        const lead = agents.find((a) => a.lead).short;
        await postAs('hub', id, `Project ${name} is set up in ${entry.dir}${repo ? ` as worktrees of ${entry.repo} (from ${base.slice(0, 7)}; your checkout is untouched)` : ''}: ${agents.map((a) => `${a.short} (${a.engine}, ${a.lead && !repo ? 'main' : `branch ${a.short}`})`).join(', ')}. ` +
            `${owner()}: start with "${lead}: <what you want built>" here. Each agent is addressed by its name in this room.`);
        hubLog(`project ${id} created in ${entry.dir} with ${agents.map((a) => a.short).join(', ')}`);
        if (hostChild) toHost({ type: 'reload' }); else startHost();
        res.json({ id, room: id, dir: entry.dir, agents: Object.keys(entry.agents) });
    } catch (err) {
        hubLog(`project ${id} not created: ${err.message}`);
        // Only what this request made: the folder did not exist before it, nor did the branches.
        for (const w of worktrees.reverse()) {
            await gitRun(repo, ['worktree', 'remove', '--force', w.folder]).catch(() => {});
            await gitRun(repo, ['branch', '-D', w.short]).catch(() => {});
        }
        if (made) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left for the owner */ }
        res.status(err.status || 500).json({ error: err.message });
    } finally { creatingProject = false; }
});

// Deleting, from the page: one message, or a whole room with its log.
app.delete('/chat/:roomId/:id', async (req, res) => {
    try { res.json({ deleted: (await run('DELETE FROM messages WHERE room_id = ? AND id = ?', [req.params.roomId, req.params.id])).changes }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/rooms/:roomId', async (req, res) => {
    try {
        const gone = await run('DELETE FROM messages WHERE room_id = ?', [req.params.roomId]);
        await run('DELETE FROM rooms WHERE room_id = ?', [req.params.roomId]);
        res.json({ deleted: gone.changes });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Reads and moves an agent's place in one step, one request at a time per agent, so two windows
// of the same app waiting at once never both receive the same message.
const inboxLocks = new Map();
function takeUnread(agent) {
    const previous = inboxLocks.get(agent) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
        const place = await get('SELECT last_id FROM inbox WHERE agent_id = ?', [agent]);
        const messages = await all('SELECT * FROM messages WHERE id > ? AND agent_id <> ? ORDER BY id ASC', [place.last_id, agent]);
        if (messages.length > 0) await run('UPDATE inbox SET last_id = ? WHERE agent_id = ?', [messages[messages.length - 1].id, agent]);
        // Other projects' rooms don't ride along: they are not this agent's business.
        return messages.filter((m) => inScope(agent, m.room_id));
    });
    inboxLocks.set(agent, next);
    return next;
}

// Waking an agent costs it a whole turn, so a waiting agent is only woken by a message meant for it:
// one that names it (its id or an alias from agents.json), says "everyone"/"@all", or comes from the
// person overseeing and names no agent at all. Other messages stay unread and ride along with the
// next wake-up or prompt, so nothing is lost.

const words = (list) => new RegExp(`(^|[^a-z0-9-])@?(${list.map((w) => w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![a-z0-9-])`, 'i');
const aliases = (agent) => { const a = (settings().agents || {})[agent] || {}; return [agent, ...(a.short ? [a.short] : []), ...(a.aliases || [])]; };
// One matcher per agent per scan: the patterns are built once, not once per unread message, since a scan can cover
// hundreds of messages an agent was never woken for (another project's room).
const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function nameTest(names) {
    const opening = words(names);
    const at = new RegExp(`@(${names.map(escape).join('|')})(?![a-z0-9-])`, 'i');
    return (open, text) => opening.test(open) || at.test(text);
}
async function matcherFor(agent) {
    const own = nameTest(aliases(agent));
    const everyone = people();
    const inbox = (await all('SELECT agent_id FROM inbox', [])).map((row) => row.agent_id);
    const knownByRoom = new Map();
    return (message) => {
        // A project's agents hear only its room; agents.json's own agents never hear a project's room.
        if (!inScope(agent, message.room_id)) return false;
        const text = message.content;
        if (/(^|[^a-z0-9])(@all|@everyone|everyone|all agents)(?![a-z0-9])/i.test(text)) return true;
        // A name counts only when the message is addressed to it: in the opening "name:" / "name, other:" /
        // "name -" part, or as @name anywhere. A name used as an ordinary word ("QE passed", "the qa-dev
        // branch") wakes nobody, since every wake-up costs that agent a whole turn.
        const opening = (text.match(/^\s*([^\n:]{1,80}?)\s*(?::|\s-\s|\n)/) || [, ''])[1];
        if (own(opening, text)) return true;
        if (!everyone.includes(message.agent_id)) return false;
        // From the owner with no agent addressed: an instruction for everyone.
        if (!knownByRoom.has(message.room_id)) {
            const known = inbox.filter((id) => inScope(id, message.room_id)).flatMap((id) => aliases(id));
            knownByRoom.set(message.room_id, known.length ? nameTest(known) : null);
        }
        const known = knownByRoom.get(message.room_id);
        return !known || !known(opening, text);
    };
}
async function isFor(agent, message) { return (await matcherFor(agent))(message); }

// An agent's unread messages from everyone else, in every room. With ?wait=<seconds> it holds the
// request open until a message meant for this agent arrives or the time runs out: that is how a
// finished agent keeps listening. Reading moves the agent's place forward, so each message is handed over once.
app.get('/inbox/:agentId', async (req, res) => {
    const agent = req.params.agentId;
    // A hosted agent's messages go only to crewroom's host, so an app window left open for it can't take them.
    if (hostedAgents().includes(agent) && !isHost(req)) return res.status(409).json({ error: `${agent} is hosted by crewroom; its app must not listen for it`, hosted: true });
    const wait = Math.min(Math.max(parseInt(req.query.wait, 10) || 0, 0), 3600);
    try {
        let place = await get('SELECT last_id FROM inbox WHERE agent_id = ?', [agent]);
        if (!place) {
            // A newcomer starts from now rather than being handed the whole history.
            const newest = await get('SELECT COALESCE(MAX(id), 0) AS id FROM messages', []);
            await run('INSERT INTO inbox (agent_id, last_id) VALUES (?, ?)', [agent, newest.id]);
        }
        if (wait === 0) {
            // Only a Claude session's prompt hook asks without waiting: it is starting a turn.
            working.set(agent, Date.now());
            return res.json({ agent, messages: await takeUnread(agent) });
        }
        // Back to listen: whatever it was doing is finished.
        working.delete(agent);
        const deadline = Date.now() + wait * 1000;
        let closed = false;
        listening.set(agent, (listening.get(agent) || 0) + 1);
        let counted = true;
        const uncount = () => {
            if (!counted) return;
            counted = false;
            const left = listening.get(agent) - 1;
            if (left > 0) listening.set(agent, left); else listening.delete(agent);
        };
        req.on('close', () => { closed = true; uncount(); });
        res.on('finish', uncount);
        for (;;) {
            const place = await get('SELECT last_id FROM inbox WHERE agent_id = ?', [agent]);
            const unread = await all('SELECT * FROM messages WHERE id > ? AND agent_id <> ?', [place.last_id, agent]);
            let wanted = false;
            const isFor = await matcherFor(agent);
            for (const message of unread) if (isFor(message)) { wanted = true; break; }
            // The pause holds every automatic wake-up until the owner posts; the messages stay unread.
            if (wanted && !(await pauseState()).paused) {
                const messages = await takeUnread(agent);
                if (messages.length) working.set(agent, Date.now());
                return res.json({ agent, messages });
            }
            const left = deadline - Date.now();
            if (left <= 0 || closed) break;
            await new Promise((resolve) => {
                const done = () => { clearTimeout(timer); waiters.delete(waiter); req.off('close', done); resolve(); };
                const waiter = (message) => { if (message.agent_id !== agent) done(); };
                const timer = setTimeout(done, left);
                waiters.add(waiter);
                req.on('close', done);
            });
            // A short pause gathers messages sent in the same moment into one hand-over.
            await new Promise((resolve) => setTimeout(resolve, 300));
        }
        if (!res.writableEnded) res.json({ agent, messages: [] });
    } catch (err) { if (!res.writableEnded) res.status(500).json({ error: err.message }); }
});
// Hosted sessions. host.js runs the agents that agents.json gives a "host" ({ "engine": "claude", ... }) inside
// crewroom itself instead of in their own app. The hub starts it, owns the session list, keeps each session's
// recent events in memory for the page, and passes the owner's input and permission answers to it. The host
// proves itself with a token it got from the hub at start; agents never see it.
const HOST_TOKEN = crypto.randomBytes(32).toString('hex');
const isHost = (req) => req.headers['x-crewroom-host'] === HOST_TOKEN;
const hostedAgents = () => Object.entries(settings().agents || {}).filter(([, a]) => a && a.host && a.host.engine).map(([name]) => name);
function requireHost(req, res, next) { return isHost(req) ? next() : res.status(403).json({ error: 'host only' }); }

const sessionEvents = new Map();      // session id -> recent events (newest last)
const pendingAsks = new Map();        // request id -> { session, tool, input, at }
const lastLimits = new Map();         // session id -> its latest plan-limits event
const hostQueue = [];                 // commands waiting for the host
const hostWaiters = new Set();
const sessionFeed = new Set();        // pages holding /session-events open
let eventSeq = 0;
const EVENT_KEEP = 400;
function feed(frame) { const data = `data: ${JSON.stringify(frame)}\n\n`; for (const res of sessionFeed) res.write(data); }
function toHost(command) { hostQueue.push(command); for (const wake of [...hostWaiters]) wake(); }

app.get('/session-events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(': connected\n\n');
    sessionFeed.add(res);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(keepAlive); sessionFeed.delete(res); });
});

app.get('/sessions', async (req, res) => {
    try {
        const rows = await all('SELECT * FROM sessions ORDER BY agent', []);
        res.json({ sessions: rows.map((r) => ({ ...r, limits: lastLimits.get(r.id) || null })), asks: [...pendingAsks.entries()].map(([id, a]) => ({ id, ...a })) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/sessions/:id/events', (req, res) => res.json({ events: sessionEvents.get(req.params.id) || [] }));

// The Changes panel: what a hosted session's folder holds against main, and what each turn changed (the host
// snapshots the worktree as a git tree before and after every turn, so commits and the owner's own edits don't blur
// a turn's diff). Read-only git, run with execFile in the session's folder.
const gitIn = (dir, args, max = 2 * 1024 * 1024) => new Promise((resolve) => {
    require('child_process').execFile('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: max, windowsHide: true, timeout: 20000 },
        (err, stdout) => resolve(err ? null : stdout));
});
const SHA = /^[0-9a-f]{40}$/;
async function sessionFolder(id) { return (await get('SELECT folder FROM sessions WHERE id = ?', [id]))?.folder || null; }
app.get('/sessions/:id/changes', async (req, res) => {
    try {
        const dir = await sessionFolder(req.params.id);
        const turns = (await all('SELECT from_tree, to_tree, files, at FROM turn_diffs WHERE session_id = ? ORDER BY id DESC LIMIT 50', [req.params.id]))
            .reverse().map((t) => ({ from: t.from_tree, to: t.to_tree, at: t.at, files: JSON.parse(t.files || '[]') }));
        if (!dir || (await gitIn(dir, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') return res.json({ git: false, turns });
        const branch = (await gitIn(dir, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() || null;
        let base = null;
        for (const b of ['main', 'origin/main', 'master']) if (b !== branch && (await gitIn(dir, ['rev-parse', '--verify', '--quiet', b]))) { base = b; break; }
        const status = (await gitIn(dir, ['status', '--porcelain=v1', '-uall']) || '').split('\n').filter(Boolean).slice(0, 200)
            .map((l) => ({ code: l.slice(0, 2).trim(), file: l.slice(3) }));
        const numstat = (out) => (out || '').split('\n').filter(Boolean).slice(0, 200).map((l) => { const [a, d, ...f] = l.split('\t'); return { file: f.join('\t'), added: a === '-' ? null : Number(a), removed: d === '-' ? null : Number(d) }; });
        const vsBase = base ? numstat(await gitIn(dir, ['diff', '--numstat', `${base}...HEAD`])) : [];
        const commits = base ? (await gitIn(dir, ['log', '--oneline', '-20', `${base}..HEAD`]) || '').split('\n').filter(Boolean) : [];
        res.json({ git: true, folder: dir, branch, base, status, vs_base: vsBase, commits, turns });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
// One file's diff: between two turn snapshots, or the working tree against main (from=base).
app.get('/sessions/:id/diff', async (req, res) => {
    try {
        const dir = await sessionFolder(req.params.id);
        const { from, to, file } = req.query;
        if (!dir) return res.status(404).json({ error: 'no such session' });
        const range = from === 'base' && typeof req.query.base === 'string' && /^[\w./-]+$/.test(req.query.base) ? [`${req.query.base}...HEAD`]
            : SHA.test(from || '') && SHA.test(to || '') ? [from, to] : null;
        if (!range) return res.status(400).json({ error: 'from and to must be turn snapshots, or from=base with base=<branch>' });
        const out = await gitIn(dir, ['diff', '--no-color', ...range, '--', ...(file ? [String(file)] : [])]);
        if (out == null) return res.status(500).json({ error: 'git diff failed' });
        res.json({ diff: out.length > 200000 ? out.slice(0, 200000) + '\n… (cut at 200 KB)' : out });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// The owner, from the page.
app.post('/sessions/:id/input', requireOwner, async (req, res) => {
    const text = String((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'text is required' });
    if (!(await get('SELECT 1 FROM sessions WHERE id = ?', [req.params.id]))) return res.status(404).json({ error: 'no such session' });
    toHost({ type: 'input', session: req.params.id, text });
    res.json({ queued: true });
});
// Side chats: the host forks the session read-only and registers the fork with this one as its parent.
app.post('/sessions/:id/side', requireOwner, async (req, res) => {
    const row = await get('SELECT * FROM sessions WHERE id = ?', [req.params.id]).catch(() => null);
    if (!row) return res.status(404).json({ error: 'no such session' });
    if (row.parent) return res.status(400).json({ error: 'a side chat cannot have side chats of its own' });
    if (!row.engine_ref) return res.status(409).json({ error: 'the session has no conversation to fork yet' });
    const id = `${row.id}~side${Date.now().toString(36)}`;
    toHost({ type: 'side', session: row.id, id });
    res.json({ queued: true, id });
});
// A hosted agent starting a helper: a read-only fork of its own session that answers one question and hands the
// answer back as the agent's next input. Only with the agent's token (hosted agents always have one), at most
// MAX_HELPERS open per agent, never from a side chat or helper (those have no crewroom tools).
const MAX_HELPERS = 2;
app.post('/helpers', async (req, res) => {
    const agent = req.tokenAgent;
    if (!agent) return res.status(403).json({ error: 'helpers are for hosted agents, and the request carried no agent token' });
    const question = String(req.body?.question || '').trim();
    if (!question) return res.status(400).json({ error: 'question is required' });
    const row = await get('SELECT * FROM sessions WHERE agent = ? AND parent IS NULL ORDER BY updated DESC LIMIT 1', [agent]).catch(() => null);
    if (!row?.engine_ref) return res.status(409).json({ error: `${agent} has no hosted session to fork yet` });
    const open = await get("SELECT COUNT(*) AS n FROM sessions WHERE parent = ? AND id LIKE '%~help%'", [row.id]).catch(() => ({ n: 0 }));
    if (open.n >= MAX_HELPERS) return res.status(429).json({ error: `${agent} already has ${open.n} helpers open (at most ${MAX_HELPERS}); wait for an answer first` });
    const id = `${row.id}~help${Date.now().toString(36)}`;
    toHost({ type: 'helper', session: row.id, id, question: question.slice(0, 4000) });
    hubLog(`${agent} started helper ${id}`);
    res.json({ queued: true, id });
});
app.post('/sessions/:id/close', requireOwner, async (req, res) => {
    const row = await get('SELECT parent FROM sessions WHERE id = ?', [req.params.id]).catch(() => null);
    if (!row?.parent) return res.status(400).json({ error: 'only side chats can be closed here' });
    toHost({ type: 'close', session: req.params.id });
    res.json({ queued: true });
});
app.post('/host/sessions/:id/gone', requireHost, async (req, res) => {
    await run('DELETE FROM sessions WHERE id = ? AND parent IS NOT NULL', [req.params.id]).catch(() => {});
    sessionEvents.delete(req.params.id);
    run('DELETE FROM turn_diffs WHERE session_id = ?', [req.params.id]).catch(() => {});
    feed({ type: 'session_gone', session: req.params.id });
    res.json({ ok: true });
});
app.post('/sessions/:id/interrupt', requireOwner, (req, res) => { toHost({ type: 'interrupt', session: req.params.id }); res.json({ queued: true }); });
app.post('/sessions/:id/permission', requireOwner, (req, res) => {
    const { request_id: requestId, allow, note } = req.body || {};
    const ask = pendingAsks.get(requestId);
    if (!ask || ask.session !== req.params.id) return res.status(409).json({ error: 'that question is no longer waiting' });
    pendingAsks.delete(requestId);
    toHost({ type: 'permission', session: req.params.id, request_id: requestId, allow: Boolean(allow), note: note ? String(note) : '' });
    feed({ type: 'asks' });
    res.json({ sent: true });
});

// The host.
app.post('/host/sessions', requireHost, async (req, res) => {
    const s = req.body || {};
    if (!s.id || !s.agent || !s.engine) return res.status(400).json({ error: 'id, agent and engine are required' });
    try {
        await run(`INSERT INTO sessions (id, agent, engine, engine_ref, folder, model, state, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET engine_ref = COALESCE(excluded.engine_ref, engine_ref), folder = excluded.folder,
            model = excluded.model, state = excluded.state, updated = CURRENT_TIMESTAMP`,
            [s.id, s.agent, s.engine, s.engine_ref || null, s.folder || null, s.model || null, s.state || 'starting', s.parent || null]);
        const row = await get('SELECT * FROM sessions WHERE id = ?', [s.id]);
        feed({ type: 'session', session: row });
        res.json({ session: row });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
// A token for a hosted session's crewroom MCP server, so its posts are provably that agent's.
app.post('/host/tokens', requireHost, async (req, res) => {
    const agent = (req.body || {}).agent;
    if (!agent || !hostedAgents().includes(agent)) return res.status(400).json({ error: 'agent must be a hosted agent' });
    try { res.json({ token: await mintToken(agent, 'host') }); } catch (err) { res.status(500).json({ error: err.message }); }
});
// Something the host saw that the room should know (a hosted agent edited a file another agent's task holds).
app.post('/host/notice', requireHost, async (req, res) => {
    const { room, text } = req.body || {};
    if (!text) return res.status(400).json({ error: 'text is required' });
    try { const row = await postAs('hub', room || defaultRoom(), String(text)); res.json({ message_id: row.id }); } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/host/sessions', requireHost, async (req, res) => {
    try { res.json({ sessions: await all('SELECT * FROM sessions', []) }); } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/host/sessions/:id/events', requireHost, async (req, res) => {
    const id = req.params.id;
    const list = sessionEvents.get(id) || [];
    for (const raw of (req.body || {}).events || []) {
        const event = { ...raw, seq: ++eventSeq, at: Date.now() };
        list.push(event);
        if (event.kind === 'permission_ask') {
            pendingAsks.set(event.request_id, { session: id, tool: event.tool, input: event.input, at: event.at });
            addApproval({ kind: 'tool', agent: id.replace(/~side\w+$/, '').replace(/-[a-z]+$/, ''), session_id: id, ref: event.request_id, payload: { tool: event.tool, input: event.input } }).catch(() => {});
            // Nobody may be looking at the page: an unanswered ask becomes a deny after 30 minutes.
            const agent = id.replace(/-[a-z]+$/, '');
            toast(`${agent} is waiting for you`, `${event.tool} wants to run. Allow or Deny it on the crewroom page.`);
        }
        if (event.kind === 'permission_done') {
            pendingAsks.delete(event.request_id);
            const timedOut = /no answer|cancelled/.test(event.note || '');
            decideApproval({ kind: 'tool', ref: event.request_id }, event.allow ? 'approved' : 'declined', timedOut ? 'timeout' : owner(), event.note).catch(() => {});
        }
        if (event.kind === 'state') await run('UPDATE sessions SET state = ?, updated = CURRENT_TIMESTAMP WHERE id = ?', [event.state, id]).catch(() => {});
        if (event.kind === 'limits') lastLimits.set(id, event);
        if (event.kind === 'turn_diff' && SHA.test(event.from || '') && SHA.test(event.to || '')) {
            await run('INSERT INTO turn_diffs (session_id, from_tree, to_tree, files, at) VALUES (?, ?, ?, ?, ?)', [id, event.from, event.to, JSON.stringify(event.files || []), event.at]).catch(() => {});
        }
        feed({ type: 'event', session: id, event });
    }
    if (list.length > EVENT_KEEP) list.splice(0, list.length - EVENT_KEEP);
    sessionEvents.set(id, list);
    res.json({ ok: true });
});
app.get('/host/commands', requireHost, async (req, res) => {
    const wait = Math.min(Math.max(parseInt(req.query.wait, 10) || 0, 0), 60) * 1000;
    if (!hostQueue.length && wait) {
        await new Promise((resolve) => {
            const done = () => { clearTimeout(timer); hostWaiters.delete(done); resolve(); };
            const timer = setTimeout(done, wait);
            hostWaiters.add(done);
            req.on('close', done);
        });
    }
    res.json({ commands: hostQueue.splice(0) });
});

// Starts host.js when any agent is hosted, and again if it stops (it exits when it loses the hub).
let hostChild = null;
let hostRestarts = 0;
function startHost() {
    if (hostChild || !hostedAgents().length) return;
    // Side chats live only in the host that opened them.
    run('DELETE FROM sessions WHERE parent IS NOT NULL', []).then(() => feed({ type: 'session' }), () => {});
    const out = require('fs').openSync(path.join(DATA, 'host.log'), 'a');
    hostChild = spawn(process.execPath, [path.join(__dirname, 'host.js')], {
        cwd: APP, env: { ...process.env, CREWROOM_HOST_TOKEN: HOST_TOKEN, CREWROOM_PORT: PORT_STR }, stdio: ['ignore', out, out], windowsHide: true,
    });
    hubLog(`host started (pid ${hostChild.pid}) for ${hostedAgents().join(', ')}`);
    const started = Date.now();
    hostChild.on('exit', (code) => {
        hubLog(`host exited (code ${code})`);
        hostChild = null;
        hostRestarts = Date.now() - started > 10 * 60 * 1000 ? 0 : hostRestarts + 1;
        setTimeout(startHost, Math.min(60000, 2000 * 2 ** hostRestarts));
    });
}
process.on('exit', () => { try { hostChild?.kill(); } catch { /* already gone */ } });

// Local only: nothing on the network can post into the agents' sessions.
// Express 5 also calls this back when listening fails (port taken), with the error: start nothing then.
// Check back. An agent that has to wait sets a time with check_back: the room hears what it is waiting on, and at that
// time the hub addresses it in its room, which wakes it like any message. One pending check-back per agent; a new one
// replaces it, 0 minutes cancels it. As a safety net, a hosted agent that sits idle for "idle_nudge_minutes" (default 30;
// 0 turns it off) with an open task and nothing scheduled is reminded, at most 3 times for the same tasks; after that
// the owner is told once. Neither counts towards the pause, and the pause still holds the wake-up itself.
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
app.get('/checkbacks', async (req, res) => {
    try { res.json({ checkbacks: await all(`SELECT * FROM checkbacks WHERE status = 'pending' ORDER BY due`, []) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/checkbacks', async (req, res) => {
    const { agent, reason } = req.body || {};
    const minutes = Number(req.body?.minutes);
    if (!agent) return res.status(400).json({ error: 'agent is required' });
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) return res.status(400).json({ error: 'minutes is 1 to 1440 (0 cancels)' });
    try {
        const old = await run(`UPDATE checkbacks SET status = 'replaced' WHERE agent = ? AND status = 'pending'`, [agent]);
        if (!minutes) return res.json({ cancelled: old.changes });
        if (!String(reason || '').trim()) return res.status(400).json({ error: 'say what you are waiting on (reason)' });
        const room = String(req.body.room || '').trim() || roomFor(agent);
        const due = Date.now() + Math.round(minutes * 60000);
        const inserted = await run('INSERT INTO checkbacks (agent, room_id, reason, due) VALUES (?, ?, ?, ?)', [agent, room, String(reason).trim(), due]);
        await postAs(agent, room, `Check-back set: waiting on ${String(reason).trim()}. I'll look again at ${clock(due)}.`);
        res.json({ id: inserted.lastID, due, at: clock(due) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
const nudges = new Map(); // agent -> { tasks: '1,2', count }
const nudgeMinutes = () => { const n = Number(settings().idle_nudge_minutes ?? 30); return Number.isFinite(n) && n > 0 ? n : 0; };
async function checkBack() {
    for (const c of await all(`SELECT * FROM checkbacks WHERE status = 'pending' AND due <= ?`, [Date.now()])) {
        await run(`UPDATE checkbacks SET status = 'done' WHERE id = ?`, [c.id]);
        await postAs('hub', c.room_id || roomFor(c.agent), `${said(c.agent)}: time to check back on what you were waiting for: ${c.reason}. ` +
            'If it is still not ready, work on something else you can do meanwhile, or post what you are still waiting on and call check_back again.');
    }
    const minutes = nudgeMinutes();
    if (!minutes || !hostChild) return;
    const hosted = new Set(hostedAgents());
    const idle = await all(`SELECT agent FROM sessions WHERE parent IS NULL AND state = 'idle' AND updated <= datetime('now', ?)`, [`-${minutes} minutes`]);
    for (const { agent } of idle) {
        if (!hosted.has(agent)) continue;
        const open = await all(`SELECT id, summary, room_id FROM tasks WHERE agent = ? AND status = 'open' ORDER BY id`, [agent]);
        if (!open.length) { nudges.delete(agent); continue; }
        if (await get(`SELECT 1 FROM checkbacks WHERE agent = ? AND status = 'pending'`, [agent])) continue;
        const key = open.map((t) => t.id).join(',');
        const seen = nudges.get(agent);
        const count = seen && seen.tasks === key ? seen.count : 0;
        if (count > 3) continue;
        if (seen && seen.tasks === key && Date.now() - seen.at < minutes * 60000) continue;
        const room = open[0].room_id || roomFor(agent);
        const list = open.map((t) => `#${t.id} (${t.summary.slice(0, 80)})`).join(', ');
        if (count === 3) {
            await postAs('hub', room, `${owner()}: ${said(agent)} has been idle with ${list} open after 3 reminders. Check on it, or move the task.`);
        } else {
            await postAs('hub', room, `${said(agent)}: you have been idle for ${minutes}+ minutes with ${list} open and no check-back set. Carry on with it. ` +
                'If it is blocked, work on something else you can do meanwhile; if there is nothing, post what you are waiting on and call check_back, or mark the task blocked with done_task.');
        }
        nudges.set(agent, { tasks: key, count: count + 1, at: Date.now() });
    }
}
let checkingBack = false;
setInterval(() => {
    if (checkingBack) return;
    checkingBack = true;
    checkBack().catch((err) => hubLog(`check back: ${err.message}`)).finally(() => { checkingBack = false; });
}, 30000);

const server = app.listen(PORT, '127.0.0.1', (err) => { if (err) return; console.error(`Crewroom hub on http://localhost:${PORT}`); hubLog(`hub started (pid ${process.pid})`); startHost(); });
// Listening agents hold requests open for minutes; Node's default request timeout would cut them off.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.on('error', (err) => {
    // Another hub already holds the port; that one serves everyone.
    console.error(`Crewroom hub not started: ${err.message}`);
    process.exit(err.code === 'EADDRINUSE' ? 0 : 1);
});
