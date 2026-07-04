const { WebSocketServer } = require('ws');
const http = require('http');
const fs   = require('fs');
const path = require('path');

// edge-tts expects the browser-style global `crypto` object (Web Crypto
// API) to generate its Sec-MS-GEC auth token. Node.js exposes this under
// require('node:crypto').webcrypto, but doesn't always attach it to
// globalThis.crypto automatically depending on the exact Node version/
// runtime flags — which is what caused "crypto is not defined" on Railway.
if (typeof globalThis.crypto === 'undefined') {
  globalThis.crypto = require('node:crypto').webcrypto;
}

const { EdgeTTS } = require('@andresaya/edge-tts');

let cachedVoiceList = null;
async function getEdgeVoiceList() {
  if (cachedVoiceList) return cachedVoiceList;
  console.log('[TTS] fetching voice list from Edge TTS service...');
  const tts = new EdgeTTS();
  cachedVoiceList = await tts.getVoices();
  console.log(`[TTS] got ${cachedVoiceList?.length ?? 0} voices from Edge TTS`);
  return cachedVoiceList;
}

async function synthesizeEdgeTTS(text, voiceShortName) {
  const tts = new EdgeTTS();
  await tts.synthesize(text, voiceShortName, {
    outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
  });
  return tts.toBuffer();
}

const PORT       = process.env.PORT || 3000;
// SCENE_DATA_DIR should point at a mounted Railway Volume (e.g. "/data") so
// scene.json survives redeploys. Without a Volume, Railway's filesystem is
// ephemeral and gets wiped on every deploy — losing the saved scene.
const SCENE_FILE   = path.join(process.env.SCENE_DATA_DIR || __dirname, 'scene.json');
const PRESETS_FILE = path.join(process.env.SCENE_DATA_DIR || __dirname, 'presets.json');
const TWITCH_FILE      = path.join(process.env.SCENE_DATA_DIR || __dirname, 'twitch_token.json');
const TWITCH_BCAST_FILE = path.join(process.env.SCENE_DATA_DIR || __dirname, 'twitch_bcast_token.json');
const MODPERMS_FILE    = path.join(process.env.SCENE_DATA_DIR || __dirname, 'modperms.json');

// ── Presets ───────────────────────────────────────────────
// Named snapshots of the full scene. Stored as a plain object
// { presetName: [element, ...] } in presets.json on the same
// Volume as scene.json so they survive redeploys.
let presets = {}; // name → elements[]

function loadPresets() {
  try {
    if (!fs.existsSync(PRESETS_FILE)) return;
    presets = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
    console.log(`[PRESETS] loaded ${Object.keys(presets).length} presets`);
  } catch (e) { console.warn('[PRESETS] could not load:', e.message); }
}
function savePresets() {
  try { fs.writeFileSync(PRESETS_FILE, JSON.stringify(presets), 'utf8'); }
  catch (e) { console.log('[PRESETS] save failed:', e.message); }
}
loadPresets();

// Diagnostics — log exactly what persistence path is in effect and whether
// it's actually writable, so a future "scene reset on deploy" report can be
// diagnosed from the logs instead of guessing whether the Volume was
// actually mounted/connected for that particular deploy.
console.log(`[SCENE] SCENE_DATA_DIR env = ${process.env.SCENE_DATA_DIR || '(not set — using local app dir, NOT persistent across redeploys)'}`);
console.log(`[SCENE] resolved scene file path = ${SCENE_FILE}`);
try {
  const dir = path.dirname(SCENE_FILE);
  fs.accessSync(dir, fs.constants.W_OK);
  console.log(`[SCENE] directory ${dir} is writable ✓`);
} catch (e) {
  console.log(`[SCENE] WARNING: directory not writable or doesn't exist — ${e.message}`);
}

// ── Persistence ──────────────────────────────────────────
const scene = new Map();
// Layer groups: id → { name, collapsed, visible }. Elements reference their
// parent group via element.groupId (null/undefined if ungrouped). A group
// itself has no x/y/w/h/rotation of its own — its bounding box is always
// derived live from its current member elements (same math the existing
// multi-select group-resize/group-rotate already uses), so dragging or
// resizing a group just transforms its members directly; nothing about the
// group object itself needs to change except membership.
const groups = new Map();
const BACKUP_DIR = path.join(process.env.SCENE_DATA_DIR || __dirname, 'backups');
const MAX_BACKUPS = 5;

function ensureBackupDir() {
  try { if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true }); }
  catch (e) { console.log(`[BACKUP] could not create backup dir: ${e.message}`); }
}
ensureBackupDir();

// Rotating numbered backups (scene.backup.1.json = most recent ... 5 =
// oldest), taken right before each save overwrites scene.json. This means
// "undo a scene:clear from yesterday" or "recover from a bad sync" is
// possible without relying on the in-memory undo stack, which is lost on
// every server restart and is per-client rather than server-wide anyway.
function rotateBackups() {
  try {
    for (let i = MAX_BACKUPS; i >= 1; i--) {
      const src = path.join(BACKUP_DIR, `scene.backup.${i}.json`);
      const dst = path.join(BACKUP_DIR, `scene.backup.${i + 1}.json`);
      if (i === MAX_BACKUPS && fs.existsSync(src)) { fs.unlinkSync(src); continue; }
      if (fs.existsSync(src)) fs.renameSync(src, dst);
    }
    if (fs.existsSync(SCENE_FILE)) {
      fs.copyFileSync(SCENE_FILE, path.join(BACKUP_DIR, 'scene.backup.1.json'));
    }
  } catch (e) {
    console.log(`[BACKUP] rotation failed: ${e.message}`);
  }
}

function listBackups() {
  try {
    return Array.from({ length: MAX_BACKUPS }, (_, i) => i + 1)
      .map(i => {
        const f = path.join(BACKUP_DIR, `scene.backup.${i}.json`);
        if (!fs.existsSync(f)) return null;
        const stat = fs.statSync(f);
        let elementCount = 0;
        try {
          const data = JSON.parse(fs.readFileSync(f, 'utf8'));
          elementCount = Array.isArray(data) ? data.length : (data.elements || []).length;
        } catch {}
        return { slot: i, mtime: stat.mtimeMs, elementCount };
      })
      .filter(Boolean);
  } catch (e) {
    console.log(`[BACKUP] list failed: ${e.message}`);
    return [];
  }
}

function restoreBackup(slot) {
  const f = path.join(BACKUP_DIR, `scene.backup.${slot}.json`);
  if (!fs.existsSync(f)) return false;
  try {
    // Snapshot current state into slot 1 first, so restoring isn't itself
    // a destructive one-way action — the thing you're replacing is still
    // recoverable right after.
    rotateBackups();
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    // Backward compatibility: older backups are a plain array of elements
    // with no groups wrapper.
    const elementList = Array.isArray(data) ? data : (data.elements || []);
    const groupList = Array.isArray(data) ? [] : (data.groups || []);
    scene.clear();
    groups.clear();
    elementList.forEach(el => scene.set(el.id, el));
    groupList.forEach(g => groups.set(g.id, g));
    saveScene();
    return true;
  } catch (e) {
    console.log(`[BACKUP] restore failed: ${e.message}`);
    return false;
  }
}

function saveScene() {
  try {
    const payload = { elements: [...scene.values()], groups: [...groups.values()] };
    console.log(`[GROUP-DEBUG] saveScene writing ${payload.groups.length} groups to disk: [${payload.groups.map(g=>g.id.slice(0,8)).join(', ')}]`);
    fs.writeFileSync(SCENE_FILE, JSON.stringify(payload), 'utf8');
  } catch (e) {
    console.log(`[SCENE] save failed: ${e.message}`);
  }
}

function loadScene() {
  try {
    if (!fs.existsSync(SCENE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(SCENE_FILE, 'utf8'));
    // Backward compatibility: older scene.json files are a plain array of
    // elements with no groups wrapper at all.
    const elementList = Array.isArray(data) ? data : (data.elements || []);
    const groupList = Array.isArray(data) ? [] : (data.groups || []);
    elementList.forEach(el => scene.set(el.id, el));
    groupList.forEach(g => groups.set(g.id, g));
    console.log(`Restored ${scene.size} elements and ${groups.size} groups from disk`);
    console.log(`[GROUP-DEBUG] raw groupList from scene.json at startup: ${JSON.stringify(groupList.map(g => ({id: g.id.slice(0,8), name: g.name})))}`);
  } catch (e) { console.warn('Could not load scene:', e.message); }
}

loadScene();

// ── Sessions & moderation ───────────────────────────────────
// Every WS connection gets a clientId, a stable color (for cursor display),
// and tracked metadata (IP, nickname if set, connect time). The admin panel
// (admin.html) reads this list over its own WS connection and can kick or
// ban a session. Bans persist across reconnect attempts (and across server
// restarts, via the same Volume used for scene.json) using two independent
// keys — IP and a per-browser device token — so a ban survives both an IP
// change and a localStorage-token "ban evasion" attempt unless BOTH change.
const sessions = new Map(); // clientId → { ws, ip, deviceToken, nickname, color, connectedAt, cursor, selection }
const BAN_FILE = path.join(process.env.SCENE_DATA_DIR || __dirname, 'bans.json');
let bannedIps = new Set();
let bannedDeviceTokens = new Set();

function loadBans() {
  try {
    if (!fs.existsSync(BAN_FILE)) return;
    const data = JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'));
    bannedIps = new Set(data.ips || []);
    bannedDeviceTokens = new Set(data.deviceTokens || []);
    console.log(`[ADMIN] loaded ${bannedIps.size} banned IPs, ${bannedDeviceTokens.size} banned device tokens`);
  } catch (e) { console.warn('[ADMIN] could not load bans:', e.message); }
}
function saveBans() {
  try {
    fs.writeFileSync(BAN_FILE, JSON.stringify({ ips: [...bannedIps], deviceTokens: [...bannedDeviceTokens] }), 'utf8');
  } catch (e) { console.log('[ADMIN] ban save failed:', e.message); }
}
loadBans();

function isBanned(ip, deviceToken) {
  return bannedIps.has(ip) || (deviceToken && bannedDeviceTokens.has(deviceToken));
}

// Tracks how many times a banned IP/device has tried to reconnect since
// being banned — surfaces "this person keeps trying to get back in" versus
// a one-off attempt. Memory-only (resets on restart); this is purely an
// awareness signal for the admin panel, not part of the ban itself.
const banAttempts = new Map(); // ip or deviceToken → { count, lastAttempt }
function recordBanAttempt(ip, deviceToken) {
  const key = bannedIps.has(ip) ? `ip:${ip}` : `dt:${deviceToken}`;
  const entry = banAttempts.get(key) || { count: 0, lastAttempt: 0 };
  entry.count++;
  entry.lastAttempt = Date.now();
  banAttempts.set(key, entry);
  broadcastBanListToAdmins();
}

// Admin auth: a single token set via the ADMIN_TOKEN env var. admin.html is
// opened as admin.html?token=... and must present this token on its WS
// connection. Without a configured token, the admin endpoint refuses all
// connections — there's no usable default, intentionally, so a forgotten
// env var fails closed rather than open.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || null;
if (!ADMIN_TOKEN) {
  console.log('[ADMIN] WARNING: ADMIN_TOKEN env var not set — admin panel will refuse all connections until it is.');
}

// Read-only access control: by default every connecting session is
// view-only. The admin grants edit access per-device, via a persistent
// allowlist of approved device tokens (same stable per-browser identifier
// already used for bans) — NOT via any URL parameter, since a client-side
// flag can trivially be edited or stripped out. A session only becomes an
// editor if its device token is on this server-side list.
const EDITORS_FILE = path.join(process.env.SCENE_DATA_DIR || __dirname, 'editors.json');
let approvedEditorTokens = new Set();
function loadApprovedEditors() {
  try {
    if (!fs.existsSync(EDITORS_FILE)) return;
    const data = JSON.parse(fs.readFileSync(EDITORS_FILE, 'utf8'));
    approvedEditorTokens = new Set(data.deviceTokens || []);
    console.log(`[EDITORS] loaded ${approvedEditorTokens.size} approved editor device tokens`);
  } catch (e) { console.warn('[EDITORS] could not load:', e.message); }
}
function saveApprovedEditors() {
  try { fs.writeFileSync(EDITORS_FILE, JSON.stringify({ deviceTokens: [...approvedEditorTokens] }), 'utf8'); }
  catch (e) { console.log('[EDITORS] save failed:', e.message); }
}
loadApprovedEditors();
const adminSockets = new Set();

const CURSOR_COLORS = ['#f87171','#fb923c','#facc15','#4ade80','#22d3ee','#818cf8','#e879f9','#fb7185'];
let nextColorIdx = 0;
function assignColor() {
  const c = CURSOR_COLORS[nextColorIdx % CURSOR_COLORS.length];
  nextColorIdx++;
  return c;
}

function broadcastSessionsToAdmins() {
  const list = [...sessions.values()].map(s => ({
    clientId: s.clientId, ip: s.ip, deviceToken: s.deviceToken,
    nickname: s.nickname, color: s.color, connectedAt: s.connectedAt,
    clientType: s.clientType, geo: s.geo, readonly: s.readonly,
  }));
  const payload = JSON.stringify({ event: 'admin:sessions', sessions: list });
  for (const sock of adminSockets) {
    if (sock.readyState === 1) sock.send(payload);
  }
}

function broadcastEditorListToAdmins() {
  const payload = JSON.stringify({ event: 'admin:editorlist', deviceTokens: [...approvedEditorTokens] });
  for (const sock of adminSockets) {
    if (sock.readyState === 1) sock.send(payload);
  }
}

// Per-element soft lock: clientId currently dragging/editing an element.
// Cleared on mouseup-equivalent (element:transform-end) or on disconnect.
const elementLocks = new Map(); // elementId → clientId

// ── HTTP server ───────────────────────────────────────────
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', clients: wss.clients.size, elements: scene.size }));
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/7tv?')) {
    const channel = new URL('http://x' + req.url).searchParams.get('channel');
    // Use this server's own public origin (protocol+host) so emote URLs we
    // hand back point at US, not directly at cdn.7tv.app.
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const origin = `${proto}://${req.headers.host}`;
    fetch7tvEmotes(channel, origin)
      .then(emotes => { res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:true,emotes})); })
      .catch(e    => { res.writeHead(500); res.end(JSON.stringify({error:e.message})); });
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/7tv-img?')) {
    const target = new URL('http://x' + req.url).searchParams.get('u');
    // Only ever proxy 7TV's own CDN — never an arbitrary URL a client could
    // pass in, to avoid turning this into an open image-fetching proxy.
    if (!target || !/^https:\/\/cdn\.7tv\.app\//.test(target)) {
      res.writeHead(400); res.end('Invalid target'); return;
    }
    fetch(target)
      .then(r => {
        if (!r.ok) { res.writeHead(r.status); res.end(); return; }
        res.setHeader('Content-Type', r.headers.get('content-type') || 'image/webp');
        res.setHeader('Cache-Control', 'public, max-age=86400'); // cache emotes for a day
        return r.arrayBuffer().then(buf => { res.writeHead(200); res.end(Buffer.from(buf)); });
      })
      .catch(() => { res.writeHead(502); res.end('Proxy fetch failed'); });
    return;
  }

  res.writeHead(404); res.end('Not found');
});

// ── WebSocket ─────────────────────────────────────────────
const wss = new WebSocketServer({ server });

function getClientIp(req) {
  // Railway (and most PaaS) sit behind a proxy — the real client IP is in
  // x-forwarded-for, not the raw socket address (which would just be the
  // proxy's own IP for every connection).
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress;
}

// ── IP geolocation (for the admin panel's country flag) ────────────
// ip-api.com requires no API key/signup and allows 45 req/min, which is
// far more than enough for occasional new connections. Results are cached
// in memory by IP so the same address is never looked up twice — repeat
// viewers/refreshes don't cost extra requests.
const geoCache = new Map(); // ip → { countryCode, country } | null (lookup failed)
async function lookupGeo(ip) {
  if (geoCache.has(ip)) return geoCache.get(ip);
  // Loopback/private addresses (local dev, same-machine testing) will never
  // resolve to a real country — skip the network call entirely.
  if (!ip || ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.')) {
    geoCache.set(ip, null);
    return null;
  }
  try {
    const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,countryCode,country`);
    const data = await res.json();
    const geo = data.status === 'success' ? { countryCode: data.countryCode, country: data.country } : null;
    geoCache.set(ip, geo);
    return geo;
  } catch (e) {
    console.log('[GEO] lookup failed for', ip, e.message);
    geoCache.set(ip, null);
    return null;
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL('http://x' + req.url);
  const ip = getClientIp(req);

  // Admin connections: a separate protocol on the same WS server, gated by
  // a token query param. Kept on the same port/server as everything else
  // since Railway only exposes one port per service.
  if (url.pathname === '/admin') {
    const token = url.searchParams.get('token');
    if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) {
      ws.close(4001, 'unauthorized');
      return;
    }
    adminSockets.add(ws);
    console.log('[ADMIN] panel connected from', ip);
    broadcastSessionsToAdmins();
    ws.on('message', (raw) => {
      try { handleAdminMessage(JSON.parse(raw.toString()), ws); } catch {}
    });
    ws.on('close', () => { adminSockets.delete(ws); console.log('[ADMIN] panel disconnected'); });
    return;
  }

  // Regular panel/overlay connection
  const deviceToken = url.searchParams.get('dt') || null;
  if (isBanned(ip, deviceToken)) {
    console.log(`[ADMIN] refused banned connection from ip=${ip} dt=${deviceToken}`);
    recordBanAttempt(ip, deviceToken);
    ws.close(4003, 'banned');
    return;
  }

  const clientId = crypto.randomUUID();
  const isReadonly = !approvedEditorTokens.has(deviceToken);
  const session = {
    clientId, ws, ip, deviceToken,
    nickname: url.searchParams.get('nick') || null,
    clientType: url.searchParams.get('type') === 'overlay' ? 'overlay' : 'panel',
    color: assignColor(),
    connectedAt: Date.now(),
    cursor: null, selection: [],
    geo: null, // filled in asynchronously below
    readonly: isReadonly,
  };
  sessions.set(clientId, session);
  console.log(`Client connected (${clientId.slice(0,8)}${isReadonly ? ', read-only' : ', editor'}). Total:`, wss.clients.size - adminSockets.size);

  // Geolocation lookup is async (network call) — don't block the
  // connection on it. Once resolved, attach it to the session and push an
  // updated session list to admins so the flag appears shortly after.
  lookupGeo(ip).then(geo => {
    if (sessions.has(clientId)) {
      session.geo = geo;
      broadcastSessionsToAdmins();
    }
  });

  // Tell this client its own identity, then send the full scene
  ws.send(JSON.stringify({ event: 'identity', clientId, color: session.color, readonly: session.readonly, hasMod: modPermTokens.has(session.deviceToken) }));
  // Send cached redemptions to mod clients so they don't lose history on page reload
  if (modPermTokens.has(session.deviceToken) && redemptionsCache.length > 0) {
    ws.send(JSON.stringify({ event: 'twitch:redemptions_list', data: redemptionsCache }));
  }
  console.log(`[GROUP-DEBUG] sending initial scene to new connection: ${scene.size} elements, ${groups.size} groups`);
  ws.send(JSON.stringify({ event: 'scene', elements: [...scene.values()], groups: [...groups.values()] }));
  broadcastSessionsToAdmins();

  ws.on('message', (raw) => {
    try { handleMessage(JSON.parse(raw.toString()), ws, session); } catch {}
  });
  ws.on('close', () => {
    sessions.delete(clientId);
    // Release any element locks this client was holding so others aren't
    // stuck unable to select something an abruptly-disconnected user had
    // grabbed.
    for (const [elId, holderId] of elementLocks) {
      if (holderId === clientId) elementLocks.delete(elId);
    }
    broadcast({ event: 'cursor:remove', clientId });
    broadcast({ event: 'locks:update', locks: [...elementLocks.entries()] });
    broadcastSessionsToAdmins();
    console.log(`Client disconnected (${clientId.slice(0,8)}). Total:`, wss.clients.size - adminSockets.size);
  });
});

let saveTimer = null;
function dirtySave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveScene, 1000);
  sceneChangedSinceBackup = true;
}

// Periodic backup snapshot — deliberately decoupled from saveScene's
// per-edit debounce (which can fire every ~1s during active dragging).
// Rotating on every save would burn through all 5 backup slots within a
// minute of normal editing, making them useless as recovery points. This
// instead takes a snapshot at most once every 10 minutes, and only if
// something actually changed since the last one.
let sceneChangedSinceBackup = false;
setInterval(() => {
  if (sceneChangedSinceBackup) {
    rotateBackups();
    sceneChangedSinceBackup = false;
  }
}, 10 * 60 * 1000);

// Events a read-only session is allowed to send — everything else (scene
// edits, group changes, admin-adjacent actions, etc) is silently dropped.
// Allowlist rather than denylist on purpose: a new event type added later
// is blocked by default unless explicitly added here.
const READONLY_ALLOWED_EVENTS = new Set(['cursor:move', 'selection:update', 'nickname:set', 'ping']);
// twitch: events have their own mod-perm check inside handleTwitchAction
const TWITCH_MOD_EVENTS = new Set(['twitch:approve_redemption','twitch:reject_redemption','twitch:get_redemptions','twitch:get_rewards','twitch:get_prediction','twitch:create_poll','twitch:end_poll','twitch:create_prediction','twitch:lock_prediction','twitch:resolve_prediction','twitch:cancel_prediction']);

function handleMessage(msg, sender, session) {
  // Twitch mod events bypass the readonly guard — they have their own
  // mod-permission check inside handleTwitchAction.
  if (TWITCH_MOD_EVENTS.has(msg.event)) {
    handleTwitchAction(msg, session, session.ws);
    return;
  }
  if (session?.readonly && !READONLY_ALLOWED_EVENTS.has(msg.event)) {
    return; // silently drop — read-only sessions can look but not touch
  }
  switch (msg.event) {
    case 'element:add':
    case 'element:update': {
      const existing = scene.get(msg.element.id);
      if (existing && existing.groupId && !msg.element.groupId) {
        console.log(`[GROUP-DEBUG] element ${msg.element.id} LOST its groupId (was ${existing.groupId}) via event:${msg.event} from clientType:${session?.clientType}`);
      }
      scene.set(msg.element.id, msg.element);
      broadcast(msg, sender);
      dirtySave();
      break;
    }
    case 'element:remove': {
      const removedEl = scene.get(msg.id);
      const formerGroupId = removedEl?.groupId;
      scene.delete(msg.id);
      elementLocks.delete(msg.id);
      broadcast(msg, sender);
      // If that was the last member of its group, the group is now empty —
      // clean it up rather than leaving a permanent empty folder behind.
      if (formerGroupId && groups.has(formerGroupId)) {
        const stillHasMembers = [...scene.values()].some(el => el.groupId === formerGroupId);
        if (!stillHasMembers) {
          console.log(`[GROUP-DEBUG] auto-deleting empty group ${formerGroupId} after removing element ${msg.id}, triggered by clientType:${session?.clientType}`);
          groups.delete(formerGroupId);
          broadcast({ event: 'group:ungroup', id: formerGroupId, elementIds: [] });
        }
      }
      dirtySave();
      break;
    }
    case 'element:visibility': {
      const el = scene.get(msg.id);
      if (el) { el.visible = msg.visible; }
      broadcast(msg, sender);
      dirtySave();
      break;
    }
    case 'element:reorder': {
      // msg.order = [id, id, ...] in new zIndex order
      msg.order.forEach((id, i) => {
        const el = scene.get(id);
        if (el) el.zIndex = i;
      });
      broadcast(msg, sender);
      dirtySave();
      break;
    }
    case 'element:transform': {
      // Reject updates to elements locked by someone else — prevents the
      // jitter that happens when two people drag the same element at once.
      // A client that legitimately holds the lock (or no one holds it yet)
      // is allowed through.
      const updates = (msg.updates || []).filter(u => {
        const holder = elementLocks.get(u.id);
        return !holder || holder === session?.clientId;
      });
      for (const u of updates) {
        const el = scene.get(u.id);
        if (el) Object.assign(el, u);
      }
      if (updates.length) broadcast({ event: 'element:transform', updates }, sender);
      dirtySave();
      break;
    }
    case 'scene:clear': {
      // Unconditional snapshot right before the most destructive action a
      // user can trigger by accident — don't wait for the periodic timer.
      rotateBackups();
      scene.clear();
      groups.clear();
      elementLocks.clear();
      broadcast(msg, sender);
      dirtySave();
      break;
    }
    case 'group:create': {
      // msg.elementIds: array of element ids to group, msg.name: optional label
      const id = msg.id || crypto.randomUUID();
      const sizeBefore = groups.size;
      console.log(`[GROUP-DEBUG] group:create received: id=${id.slice(0,8)} name="${msg.name}" elementIds=${JSON.stringify(msg.elementIds)} from clientType:${session?.clientType} deviceToken:${session?.deviceToken?.slice(0,8)} | groups.size before=${sizeBefore}`);
      groups.set(id, { id, name: msg.name || 'Группа', collapsed: false, visible: true });
      console.log(`[GROUP-DEBUG] groups.size after set()=${groups.size} (expected ${sizeBefore + (sizeBefore === groups.size ? 0 : 1)}) | all ids now: [${[...groups.keys()].map(k=>k.slice(0,8)).join(', ')}]`);
      (msg.elementIds || []).forEach(elId => {
        const el = scene.get(elId);
        if (el) el.groupId = id;
      });
      broadcast({ event: 'group:create', id, name: groups.get(id).name, elementIds: msg.elementIds || [] }, sender);
      dirtySave();
      break;
    }
    case 'group:ungroup': {
      const id = msg.id;
      if (!groups.has(id)) break;
      const memberIds = [];
      for (const el of scene.values()) {
        if (el.groupId === id) { el.groupId = null; memberIds.push(el.id); }
      }
      console.log(`[GROUP-DEBUG] group:ungroup for ${id} (${memberIds.length} members) triggered by clientType:${session?.clientType}, deviceToken:${session?.deviceToken?.slice(0,8)}`);
      groups.delete(id);
      broadcast({ event: 'group:ungroup', id, elementIds: memberIds }, sender);
      dirtySave();
      break;
    }
    case 'group:rename': {
      const g = groups.get(msg.id);
      if (!g) break;
      g.name = (msg.name || '').trim().slice(0, 40) || g.name;
      broadcast({ event: 'group:rename', id: msg.id, name: g.name }, sender);
      dirtySave();
      break;
    }
    case 'group:collapse': {
      // UI-only state (which groups are expanded/collapsed in the layers
      // panel), but still synced so it's consistent if multiple people have
      // the panel open — avoids one person's collapsed group looking
      // mysteriously different to another.
      const g = groups.get(msg.id);
      if (!g) break;
      g.collapsed = !!msg.collapsed;
      broadcast({ event: 'group:collapse', id: msg.id, collapsed: g.collapsed }, sender);
      break;
    }
    case 'group:visibility': {
      // Cascades to every member element's own visible flag, reusing the
      // exact same element:visibility shape the rest of the app already
      // understands — overlay.html needs no group-awareness at all, it
      // just sees a batch of normal per-element visibility changes.
      const g = groups.get(msg.id);
      if (!g) break;
      g.visible = !!msg.visible;
      const affected = [];
      for (const el of scene.values()) {
        if (el.groupId === msg.id) { el.visible = g.visible; affected.push(el.id); }
      }
      broadcast({ event: 'group:visibility', id: msg.id, visible: g.visible, elementIds: affected }, sender);
      dirtySave();
      break;
    }
    case 'preset:save': {
      // Save current live scene under the given name. Overwrites if a preset
      // with that name already exists — the panel shows a confirmation dialog
      // for this case before sending.
      const name = (msg.name || '').trim().slice(0, 40);
      if (!name) break;
      presets[name] = [...scene.values()];
      savePresets();
      // Tell all clients the preset list changed so their UIs update.
      broadcast({ event: 'preset:list', presets: Object.keys(presets) });
      break;
    }
    case 'preset:load': {
      const name = (msg.name || '').trim();
      if (!presets[name]) break;
      // Snapshot current scene before replacing it — same protection as
      // scene:clear, since loading a preset is equally destructive.
      rotateBackups();
      scene.clear();
      groups.clear(); // presets predate group support — never contain group data
      elementLocks.clear();
      presets[name].forEach(el => scene.set(el.id, el));
      broadcast({ event: 'scene', elements: [...scene.values()], groups: [...groups.values()] });
      dirtySave();
      break;
    }
    case 'preset:delete': {
      const name = (msg.name || '').trim();
      if (!presets[name]) break;
      delete presets[name];
      savePresets();
      broadcast({ event: 'preset:list', presets: Object.keys(presets) });
      break;
    }
    case 'preset:list': {
      sender.send(JSON.stringify({ event: 'preset:list', presets: Object.keys(presets) }));
      break;
    }
    case 'video:control': {
      // Transient playback state — don't persist to scene.json, just relay
      // live to all connected overlays/panels.
      broadcast(msg, sender);
      break;
    }
    case 'timer:control': {
      // Dedicated channel for timer pause/resume/reset — also updates the
      // persisted scene element (so a reload picks up the current paused
      // state) in addition to relaying live to all clients.
      const el = scene.get(msg.id);
      if (el) {
        if (typeof msg.paused === 'boolean') el.paused = msg.paused;
        if (msg.pausedAtTs !== undefined) el.pausedAtTs = msg.pausedAtTs;
        if (msg.targetTs !== undefined) el.targetTs = msg.targetTs;
        if (msg.startTs !== undefined) el.startTs = msg.startTs;
      }
      broadcast(msg, sender);
      dirtySave();
      break;
    }
    case 'cursor:move': {
      // Throttled client-side already — just relay live position + selection.
      if (session) {
        session.cursor = { x: msg.x, y: msg.y };
        broadcast({ event: 'cursor:update', clientId: session.clientId, color: session.color,
          nickname: session.nickname, x: msg.x, y: msg.y }, sender);
      }
      break;
    }
    case 'selection:update': {
      if (session) {
        session.selection = msg.ids || [];
        broadcast({ event: 'selection:broadcast', clientId: session.clientId, color: session.color,
          nickname: session.nickname, ids: session.selection }, sender);
      }
      break;
    }
    case 'lock:acquire': {
      // Grant the lock only if free or already held by this same client
      // (re-acquiring, e.g. starting a new drag on the same element).
      const holder = elementLocks.get(msg.id);
      if (!holder || holder === session?.clientId) {
        elementLocks.set(msg.id, session?.clientId);
        broadcast({ event: 'lock:granted', id: msg.id, clientId: session?.clientId, color: session?.color });
      } else {
        // Tell only the requester it's denied, so their UI can show "locked by X"
        sender.send(JSON.stringify({ event: 'lock:denied', id: msg.id, holderColor:
          sessions.get(holder)?.color, holderNickname: sessions.get(holder)?.nickname }));
      }
      break;
    }
    case 'lock:release': {
      if (elementLocks.get(msg.id) === session?.clientId) {
        elementLocks.delete(msg.id);
        broadcast({ event: 'lock:released', id: msg.id });
      }
      break;
    }
    case 'nickname:set': {
      if (session) {
        session.nickname = (msg.nickname || '').slice(0, 24) || null;
        broadcastSessionsToAdmins();
      }
      break;
    }
  }
}

function broadcast(msg, exclude = null) {
  const payload = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client !== exclude && client.readyState === 1) client.send(payload);
  }
}

// ── Admin commands ──────────────────────────────────────────
async function handleAdminMessage(msg, adminWs) {
  switch (msg.event) {
    case 'admin:kick': {
      // Disconnects the session but does NOT ban it — they can reconnect.
      const session = sessions.get(msg.clientId);
      if (session) {
        session.ws.close(4002, 'kicked by admin');
        console.log(`[ADMIN] kicked session ${msg.clientId.slice(0,8)} (${session.ip})`);
      }
      break;
    }
    case 'admin:approve_editor': {
      const deviceToken = msg.deviceToken;
      if (!deviceToken) break;
      approvedEditorTokens.add(deviceToken);
      saveApprovedEditors();
      // Apply immediately to any live session with this device token —
      // no reconnect required to start editing.
      for (const session of sessions.values()) {
        if (session.deviceToken === deviceToken && session.readonly) {
          session.readonly = false;
          session.ws.send(JSON.stringify({ event: 'access:changed', readonly: false }));
        }
      }
      broadcastEditorListToAdmins();
      broadcastSessionsToAdmins();
      break;
    }
    case 'admin:revoke_editor': {
      const deviceToken = msg.deviceToken;
      if (!deviceToken) break;
      approvedEditorTokens.delete(deviceToken);
      saveApprovedEditors();
      for (const session of sessions.values()) {
        if (session.deviceToken === deviceToken && !session.readonly) {
          session.readonly = true;
          session.ws.send(JSON.stringify({ event: 'access:changed', readonly: true }));
        }
      }
      broadcastEditorListToAdmins();
      broadcastSessionsToAdmins();
      break;
    }
    case 'admin:get_editors': {
      adminWs.send(JSON.stringify({ event: 'admin:editorlist', deviceTokens: [...approvedEditorTokens] }));
      break;
    }
    case 'admin:grant_mod': {
      const dt = msg.deviceToken;
      if (!dt) break;
      modPermTokens.add(dt);
      saveModPerms();
      // Notify the live session immediately if they're connected
      for (const session of sessions.values()) {
        if (session.deviceToken === dt) {
          session.ws.send(JSON.stringify({ event: 'mod:access_changed', hasMod: true }));
        }
      }
      adminWs.send(JSON.stringify({ event: 'admin:modperms', deviceTokens: [...modPermTokens] }));
      break;
    }
    case 'admin:revoke_mod': {
      const dt = msg.deviceToken;
      if (!dt) break;
      modPermTokens.delete(dt);
      saveModPerms();
      for (const session of sessions.values()) {
        if (session.deviceToken === dt) {
          session.ws.send(JSON.stringify({ event: 'mod:access_changed', hasMod: false }));
        }
      }
      adminWs.send(JSON.stringify({ event: 'admin:modperms', deviceTokens: [...modPermTokens] }));
      break;
    }
    case 'admin:get_modperms': {
      adminWs.send(JSON.stringify({ event: 'admin:modperms', deviceTokens: [...modPermTokens] }));
      break;
    }
    case 'admin:get_twitch_status': {
      const serverBase = `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000'}`;
      adminWs.send(JSON.stringify({
        event: 'admin:twitch_status',
        mod_authenticated: !!twitchToken.access_token, mod_login: twitchToken.mod_login,
        broadcaster_authenticated: !!broadcasterToken.access_token, broadcaster_login: broadcasterToken.broadcaster_login,
        modAuthUrl: `${serverBase}/twitch/auth`,
        broadcasterAuthUrl: `${serverBase}/twitch/broadcaster-auth`,
      }));
      break;
    }
    case 'admin:revoke_broadcaster': {
      broadcasterToken = { access_token: null, refresh_token: null, broadcaster_id: null, broadcaster_login: null };
      saveBroadcasterToken();
      console.log('[TWITCH-MOD] broadcaster token revoked');
      const serverBase = `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000'}`;
      adminWs.send(JSON.stringify({
        event: 'admin:twitch_status',
        mod_authenticated: !!twitchToken.access_token, mod_login: twitchToken.mod_login,
        broadcaster_authenticated: false, broadcaster_login: null,
        modAuthUrl: `${serverBase}/twitch/auth`,
        broadcasterAuthUrl: `${serverBase}/twitch/broadcaster-auth`,
      }));
      break;
    }
    case 'admin:reconnect_eventsub': {
      console.log('[EVENTSUB] manual reconnect requested from admin');
      connectEventSub();
      adminWs.send(JSON.stringify({ event: 'admin:toast', message: 'EventSub переподключается...' }));
      break;
    }
    case 'admin:set_broadcaster': {
      const login = (msg.login || '').trim().toLowerCase();
      if (!login) break;
      const lookupToken = twitchToken.access_token || broadcasterToken.access_token;
      if (!lookupToken) {
        adminWs.send(JSON.stringify({ event: 'admin:twitch_error', message: 'Сначала авторизуйся через Twitch (кнопка «Войти (ты — мод)»)' }));
        break;
      }
      try {
        const r = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, {
          headers: { 'Authorization': `Bearer ${lookupToken}`, 'Client-Id': TWITCH_CLIENT_ID },
        });
        const data = await r.json();
        const user = data.data?.[0];
        if (!user) throw new Error(`Пользователь «${login}» не найден`);
        broadcasterToken.broadcaster_id = user.id;
        broadcasterToken.broadcaster_login = user.login;
        // Don't overwrite access_token — we only know the ID, not their token
        saveBroadcasterToken();
        console.log(`[TWITCH-MOD] broadcaster_id set manually to ${user.login} (${user.id})`);
        if (twitchToken.access_token) connectEventSub();
        const serverBase2 = `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000'}`;
        adminWs.send(JSON.stringify({
          event: 'admin:twitch_status',
          mod_authenticated: !!twitchToken.access_token, mod_login: twitchToken.mod_login,
          broadcaster_authenticated: !!broadcasterToken.access_token, broadcaster_login: broadcasterToken.broadcaster_login,
          modAuthUrl: `${serverBase2}/twitch/auth`,
          broadcasterAuthUrl: `${serverBase2}/twitch/broadcaster-auth`,
        }));
        toast && adminWs.send(JSON.stringify({ event: 'admin:toast', message: `Стример установлен: ${user.login}` }));
      } catch (e) {
        adminWs.send(JSON.stringify({ event: 'admin:twitch_error', message: e.message }));
      }
      break;
    }
    case 'admin:ban': {
      // Bans by IP and/or device token (both, by default) and disconnects
      // the live session if currently connected.
      const session = sessions.get(msg.clientId);
      if (session) {
        bannedIps.add(session.ip);
        if (session.deviceToken) bannedDeviceTokens.add(session.deviceToken);
        saveBans();
        session.ws.close(4003, 'banned by admin');
        console.log(`[ADMIN] banned ip=${session.ip} dt=${session.deviceToken}`);
      } else if (msg.ip) {
        // Allow banning a raw IP even after the session already disconnected
        bannedIps.add(msg.ip);
        saveBans();
      }
      broadcastBanListToAdmins();
      break;
    }
    case 'admin:unban': {
      if (msg.ip) { bannedIps.delete(msg.ip); banAttempts.delete(`ip:${msg.ip}`); }
      if (msg.deviceToken) { bannedDeviceTokens.delete(msg.deviceToken); banAttempts.delete(`dt:${msg.deviceToken}`); }
      saveBans();
      broadcastBanListToAdmins();
      break;
    }
    case 'admin:get_bans': {
      adminWs.send(JSON.stringify({ event: 'admin:banlist', ips: [...bannedIps], deviceTokens: [...bannedDeviceTokens], attempts: [...banAttempts] }));
      break;
    }
    case 'admin:list_backups': {
      adminWs.send(JSON.stringify({ event: 'admin:backuplist', backups: listBackups() }));
      break;
    }
    case 'admin:restore_backup': {
      const ok = restoreBackup(msg.slot);
      if (ok) {
        // Push the restored scene to every connected panel/overlay right
        // away — without this, restoring would be invisible until each
        // client happened to reconnect.
        broadcast({ event: 'scene', elements: [...scene.values()], groups: [...groups.values()] });
        console.log(`[BACKUP] restored from slot ${msg.slot}`);
      }
      adminWs.send(JSON.stringify({ event: 'admin:restore_result', ok, slot: msg.slot }));
      adminWs.send(JSON.stringify({ event: 'admin:backuplist', backups: listBackups() }));
      break;
    }
  }
}

function broadcastBanListToAdmins() {
  const payload = JSON.stringify({ event: 'admin:banlist', ips: [...bannedIps], deviceTokens: [...bannedDeviceTokens], attempts: [...banAttempts] });
  for (const sock of adminSockets) {
    if (sock.readyState === 1) sock.send(payload);
  }
}

function parse7tvEmoteList(emoteList, origin) {
  return emoteList.map(e => {
    const host  = e?.data?.host ?? e?.host;
    const files = host?.files ?? [];
    if (!host?.url || !files.length) return null;
    const f = files.find(f => /^4x/.test(f.name))
           || files.find(f => /^3x/.test(f.name))
           || files.find(f => /^2x/.test(f.name))
           || files[files.length - 1];
    const name = e.name || e?.data?.name || '?';
    if (!f) return null;
    const realUrl = `https:${host.url}/${f.name}`;
    // Proxy the image through our own server instead of pointing directly
    // at cdn.7tv.app — some viewers' ISPs block 7TV's domains outright,
    // which made emotes silently fail to load for them during a live stream.
    return { name, url: `${origin}/7tv-img?u=${encodeURIComponent(realUrl)}` };
  }).filter(Boolean);
}

async function fetch7tvEmotes(channel, origin) {
  console.log(`[7TV] fetching for: "${channel}"`);
  const ch = channel.toLowerCase().trim();

  const gqlRes = await fetch('https://7tv.io/v3/gql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `{
      users(query: "${ch}") {
        id username connections { platform username }
        emote_sets { emotes { name data { host { url files { name } } } } }
      }
    }` })
  });

  if (!gqlRes.ok) throw new Error(`7TV GQL ${gqlRes.status}`);
  const gql = await gqlRes.json();
  const users = gql?.data?.users ?? [];

  // Find exact match by 7TV username or Twitch connection login
  const match = users.find(u =>
    (u.username || '').toLowerCase() === ch ||
    (u.connections || []).some(c =>
      c.platform === 'TWITCH' && (c.username || '').toLowerCase() === ch
    )
  );

  if (!match) throw new Error(`Канал "${channel}" не найден на 7TV`);

  let list = [];
  (match.emote_sets || []).forEach(s => { list = list.concat(s.emotes || []); });
  console.log(`[7TV] found ${list.length} emotes for "${match.username}"`);
  return parse7tvEmoteList(list, origin);
}



// ── Twitch IRC TTS (via WebSocket — works through Railway's network) ──────
const WebSocketClient = require('ws');

let twitchChannel     = process.env.TWITCH_CHANNEL || 'mellsher';
let twitchWs          = null;
let twitchReconnTimer = null;
let twitchPingTimer   = null;
let twitchWatchdog    = null;
let twitchReconnAttempts = 0;

// Permissions — updated by panel via POST /tts/channel or /tts/perms
let ttsPerms = { mods: true, vips: false, all: false };
let ttsAllowedUsers = new Set(); // custom nicks (lowercase)

function connectTwitch(channel, force = false) {
  const normalizedChannel = channel.toLowerCase().replace(/^#/, '');

  // Idempotency guard: if already connected to this exact channel and the
  // socket is healthy, don't tear down and reconnect — this was the actual
  // cause of the constant code=1005 cycle (panel POSTs /tts/channel on every
  // perms change, which used to force a full reconnect every time).
  if (!force && twitchWs && twitchWs.readyState === WebSocketClient.OPEN &&
      twitchChannel === normalizedChannel) {
    console.log(`[TTS] already connected to #${normalizedChannel}, skipping reconnect`);
    return;
  }

  console.log(`[TTS] connectTwitch() called for "${channel}" — stack:`, new Error().stack.split('\n')[2]?.trim());
  if (twitchWs) { try { twitchWs.close(); } catch {} twitchWs = null; }
  clearTimeout(twitchReconnTimer);
  clearInterval(twitchPingTimer);
  clearInterval(twitchWatchdog);
  twitchChannel = normalizedChannel;
  console.log(`[TTS] Connecting to #${twitchChannel} via WSS...`);

  const sock = new WebSocketClient('wss://irc-ws.chat.twitch.tv:443');
  twitchWs = sock;
  let lastMsgAt = Date.now();

  sock.on('open', () => {
    console.log('[TTS] WS opened, sending auth sequence...');
    lastMsgAt = Date.now();
    const token = process.env.TWITCH_OAUTH_TOKEN; // e.g. "oauth:abcdef123..." — optional, falls back to anonymous
    const nick  = token ? (process.env.TWITCH_BOT_NICK || 'overlay_bot') : ('justinfan' + Math.floor(Math.random()*99999));
    sock.send(`PASS ${token || 'oauth:ANONYMOUS'}`);
    sock.send(`NICK ${nick}`);
    sock.send('CAP REQ :twitch.tv/tags');
    console.log(`[TTS] auth mode: ${token ? 'OAuth (' + nick + ')' : 'anonymous'}`);
    setTimeout(() => {
      if (sock.readyState === WebSocketClient.OPEN) {
        sock.send(`JOIN #${twitchChannel}`);
      }
    }, 500);

    // Protocol-level WS ping (not IRC text) — keeps proxies/load-balancers from killing idle conns
    // Testing aggressive 5s interval to diagnose Railway egress idle timeout
    twitchPingTimer = setInterval(() => {
      if (sock.readyState === WebSocketClient.OPEN) {
        try { sock.ping(); } catch {}
      }
    }, 5 * 1000);

    twitchWatchdog = setInterval(() => {
      if (Date.now() - lastMsgAt > 6 * 60 * 1000) {
        console.log('[TTS] watchdog: no data for 6min, forcing reconnect');
        try { sock.terminate(); } catch {}
      }
    }, 60 * 1000);
  });

  sock.on('pong', () => { lastMsgAt = Date.now(); });

  sock.on('message', raw => {
    lastMsgAt = Date.now();
    twitchReconnAttempts = 0; // got data — connection healthy, reset backoff
    const text = raw.toString();
    console.log('[TTS] RAW:', text.replace(/\r\n/g, ' | ').slice(0, 300));
    const lines = text.split('\r\n').filter(Boolean);
    for (const line of lines) {
      if (line.startsWith('PING')) { sock.send('PONG :tmi.twitch.tv'); continue; }

      // Tagged message format:
      // @badge-info=...;badges=moderator/1;...;display-name=User;... PRIVMSG #chan :msg
      let tags = {}, rest = line;
      if (line.startsWith('@')) {
        const sp = line.indexOf(' ');
        const tagStr = line.slice(1, sp);
        rest = line.slice(sp + 1);
        tagStr.split(';').forEach(t => {
          const [k, v] = t.split('=');
          tags[k] = v || '';
        });
      }

      if (line.includes('NOTICE')) {
        console.log('[TTS] NOTICE:', line);
      }

      const match = rest.match(/^:([^!]+)![^ ]+ PRIVMSG #[^ ]+ :(.+)$/);
      if (!match) continue;
      const user = match[1].toLowerCase();
      const msgText = match[2].trim();
      if (!msgText.toLowerCase().startsWith('!tts ')) continue;
      const ttsText = msgText.slice(5).trim();
      if (!ttsText) continue;

      const badges = tags['badges'] || '';
      const isBroadcaster = badges.includes('broadcaster');
      const isMod = badges.includes('moderator') || isBroadcaster;
      const isVip = badges.includes('vip');
      const isAllowedUser = ttsAllowedUsers.has(user);

      const allowed =
        isBroadcaster ||
        ttsPerms.all ||
        (ttsPerms.mods && isMod) ||
        (ttsPerms.vips && isVip) ||
        isAllowedUser;

      console.log(`[TTS] msg from ${user} | mod=${isMod} vip=${isVip} inList=${isAllowedUser} | perms=${JSON.stringify(ttsPerms)} | allowed=${allowed}`);

      if (!allowed) continue;

      // Pick a voice: per-user override > role-based (mod/vip) > default.
      // Checked in order of specificity — a personally assigned voice wins
      // even if the user also happens to be a mod/vip.
      let voice = ttsVoices.default;
      if (ttsVoices.users[user]) voice = ttsVoices.users[user];
      else if (isMod && ttsVoices.mods) voice = ttsVoices.mods;
      else if (isVip && ttsVoices.vips) voice = ttsVoices.vips;

      broadcastTTS(ttsText, user, voice);
    }
  });

  sock.on('error', err => console.log('[TTS] ws error:', err.message));
  sock.on('close', (code, reason) => {
    twitchReconnAttempts++;
    const delay = Math.min(30000, 2000 * Math.pow(1.5, twitchReconnAttempts));
    console.log(`[TTS] closed — code=${code} reason="${reason?.toString() || ''}" — attempt #${twitchReconnAttempts}, retry in ${Math.round(delay/1000)}s...`);
    clearInterval(twitchPingTimer);
    clearInterval(twitchWatchdog);
    twitchReconnTimer = setTimeout(() => connectTwitch(twitchChannel, true), delay);
  });
}

// Voice assignment: default + per-role + per-user overrides.
// Voice names are Edge TTS ShortNames, e.g. "ru-RU-SvetlanaNeural".
let ttsVoices = {
  default: 'ru-RU-SvetlanaNeural',
  mods: null,
  vips: null,
  users: {}, // { username: voiceShortName }
};

async function broadcastTTS(text, user, voice) {
  const msg = JSON.stringify({ event: 'tts', text, user, voice });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

// HTTP endpoint — update channel + permissions
const origHandler = server.listeners('request')[0];
server.removeAllListeners('request');
server.on('request', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.method === 'POST' && req.url === '/tts/channel') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (data.channel) connectTwitch(data.channel);
        if (data.perms)   Object.assign(ttsPerms, data.perms);
        if (data.users)   ttsAllowedUsers = new Set(data.users.map(u => u.toLowerCase()));
        console.log('[TTS] perms:', ttsPerms, 'users:', [...ttsAllowedUsers]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, channel: twitchChannel }));
      } catch(e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/tts/perms') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ perms: ttsPerms, users: [...ttsAllowedUsers] }));
    return;
  }

  if (req.method === 'POST' && req.url === '/tts/perms') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (data.perms) Object.assign(ttsPerms, data.perms);
        if (data.users) ttsAllowedUsers = new Set(data.users.map(u => u.toLowerCase()));
        console.log('[TTS] perms updated:', ttsPerms, 'users:', [...ttsAllowedUsers]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch(e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/health') {
    if (shuttingDown) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, status: 'shutting down' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      sceneElements: scene.size,
      connectedSessions: sessions.size,
    }));
    return;
  }

  if (req.method === 'GET' && req.url === '/tts/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      channel: twitchChannel,
      connected: !!(twitchWs && twitchWs.readyState === WebSocketClient.OPEN),
      perms: ttsPerms,
      users: [...ttsAllowedUsers],
      voices: ttsVoices,
    }));
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/tts/voices-debug')) {
    // Diagnostic endpoint: dumps the raw first voice object and total count,
    // so we can see actual field names/values instead of guessing why the
    // voice list might be coming back empty in the real UI.
    getEdgeVoiceList()
      .then(voices => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          totalCount: voices?.length ?? 0,
          isArray: Array.isArray(voices),
          firstVoiceRaw: voices?.[0] ?? null,
          sampleLocales: voices?.slice(0, 5).map(v => v.Locale) ?? [],
        }, null, 2));
      })
      .catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, stack: e.stack }));
      });
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/tts/voices')) {
    // List available Edge TTS voices, optionally filtered by language prefix
    // e.g. /tts/voices?lang=ru
    const url = new URL('http://x' + req.url);
    const langFilter = url.searchParams.get('lang');
    getEdgeVoiceList()
      .then(voices => {
        const filtered = langFilter
          ? voices.filter(v => v.Locale.toLowerCase().startsWith(langFilter.toLowerCase()))
          : voices;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, voices: filtered }));
      })
      .catch(e => {
        console.log('[TTS] voice list error:', e.message, e.stack?.split('\n')[1]);
        res.writeHead(500); res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  if (req.method === 'POST' && req.url === '/tts/voices/assign') {
    // Admin panel sends { voices: { default, mods, vips, users } }
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const { voices } = JSON.parse(body);
        if (!voices) throw new Error('missing voices');
        if (voices.default) ttsVoices.default = voices.default;
        if (voices.mods !== undefined) ttsVoices.mods = voices.mods || null;
        if (voices.vips !== undefined) ttsVoices.vips = voices.vips || null;
        if (voices.users) {
          ttsVoices.users = {};
          for (const [k, v] of Object.entries(voices.users)) {
            if (v) ttsVoices.users[k.toLowerCase()] = v;
          }
        }
        console.log('[TTS] voices assigned via admin:', JSON.stringify(ttsVoices));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch(e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/tts/voices') {
    // Set voice assignments: { default, mods, vips, users: {nick: voice} }
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (data.default) ttsVoices.default = data.default;
        if (data.mods !== undefined) ttsVoices.mods = data.mods || null;
        if (data.vips !== undefined) ttsVoices.vips = data.vips || null;
        if (data.users) {
          ttsVoices.users = {};
          for (const [k, v] of Object.entries(data.users)) {
            if (v) ttsVoices.users[k.toLowerCase()] = v;
          }
        }
        console.log('[TTS] voices updated:', JSON.stringify(ttsVoices));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, voices: ttsVoices }));
      } catch(e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/tts/synthesize') {
    // Synthesize text with a given voice, return MP3 audio bytes directly.
    // Used by the overlay to actually produce the speech audio.
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const { text, voice } = JSON.parse(body);
        if (!text) { res.writeHead(400); res.end('Missing text'); return; }
        const audioBuf = await synthesizeEdgeTTS(text, voice || ttsVoices.default);
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
        res.end(audioBuf);
      } catch(e) {
        console.log('[TTS] synth error:', e.message);
        res.writeHead(500); res.end('Synthesis failed: ' + e.message);
      }
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/twitch/debug-urls') {
    const serverBase = `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000'}`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      RAILWAY_PUBLIC_DOMAIN: process.env.RAILWAY_PUBLIC_DOMAIN || '(not set)',
      modCallback: `${serverBase}/twitch/callback`,
      broadcasterCallback: `${serverBase}/twitch/broadcaster-callback`,
    }));
    return;
  }

  if (req.method === 'GET' && req.url === '/twitch/broadcaster-auth') {
    const serverBase = `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000'}`;
    const redirectUri = `${serverBase}/twitch/broadcaster-callback`;
    console.log(`[TWITCH-MOD] broadcaster-auth redirect_uri: ${redirectUri}`);
    const params = new URLSearchParams({
      client_id: TWITCH_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: TWITCH_SCOPES,
      force_verify: 'true',
    });
    res.writeHead(302, { Location: `https://id.twitch.tv/oauth2/authorize?${params}` });
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url?.startsWith('/twitch/broadcaster-callback')) {
    const url = new URL(req.url, 'http://localhost');
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    if (error || !code) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end(`OAuth error: ${error || 'no code'}`);
      return;
    }
    try {
      const serverBase = `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000'}`;
      const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: `${serverBase}/twitch/broadcaster-callback`, client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET }),
      });
      if (!tokenRes.ok) throw new Error(`Token exchange failed: ${tokenRes.status}`);
      const tokens = await tokenRes.json();
      const userRes = await fetch('https://api.twitch.tv/helix/users', {
        headers: { 'Authorization': `Bearer ${tokens.access_token}`, 'Client-Id': TWITCH_CLIENT_ID },
      });
      const userData = await userRes.json();
      const user = userData.data?.[0];
      broadcasterToken = { access_token: tokens.access_token, refresh_token: tokens.refresh_token, broadcaster_id: user?.id, broadcaster_login: user?.login };
      saveBroadcasterToken();
      console.log(`[TWITCH-MOD] broadcaster authorized: ${user?.login} (${user?.id})`);
      // Reconnect EventSub with the newly known broadcaster_id
      if (twitchToken.access_token) connectEventSub();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:sans-serif;padding:40px;background:#0e0e12;color:#e8e8f0"><h2>✅ Стример авторизован: <b>${user?.login}</b></h2><p>Можно закрыть эту страницу.</p></body></html>`);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`Error: ${e.message}`);
    }
    return;
  }

  if (req.method === 'GET' && req.url === '/twitch/auth') {
    const params = new URLSearchParams({
      client_id: TWITCH_CLIENT_ID,
      redirect_uri: TWITCH_REDIRECT_URI,
      response_type: 'code',
      scope: TWITCH_SCOPES,
      force_verify: 'true',
    });
    res.writeHead(302, { Location: `https://id.twitch.tv/oauth2/authorize?${params}` });
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url?.startsWith('/twitch/callback')) {
    const url = new URL(req.url, 'http://localhost');
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    if (error || !code) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end(`OAuth error: ${error || 'no code'}`);
      return;
    }
    try {
      const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: TWITCH_REDIRECT_URI, client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET }),
      });
      if (!tokenRes.ok) throw new Error(`Token exchange failed: ${tokenRes.status}`);
      const tokens = await tokenRes.json();
      // Fetch broadcaster info
      const userRes = await fetch('https://api.twitch.tv/helix/users', {
        headers: { 'Authorization': `Bearer ${tokens.access_token}`, 'Client-Id': TWITCH_CLIENT_ID },
      });
      const userData = await userRes.json();
      const user = userData.data?.[0];
      twitchToken = { ...twitchToken, access_token: tokens.access_token, refresh_token: tokens.refresh_token, mod_id: user?.id, mod_login: user?.login };
      saveTwitchToken();
      console.log(`[TWITCH-MOD] authorized moderator as ${user?.login} (${user?.id})`);
      if (twitchToken.broadcaster_id) connectEventSub();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:sans-serif;padding:40px;background:#0e0e12;color:#e8e8f0"><h2>✅ Авторизован как модератор: <b>${user?.login}</b></h2><p>${twitchToken.broadcaster_id ? `Стример: <b>${twitchToken.broadcaster_login || twitchToken.broadcaster_id}</b>` : '⚠️ Стример ещё не задан — введи его в админке.'}</p><p>Можно закрыть эту страницу.</p></body></html>`);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`Error: ${e.message}`);
    }
    return;
  }

  if (req.method === 'GET' && req.url === '/twitch/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ authenticated: !!twitchToken.access_token, login: twitchToken.login, broadcaster_id: twitchToken.broadcaster_id, eventsub: eventSubWs?.readyState === 1 }));
    return;
  }

  origHandler(req, res);
});

connectTwitch(twitchChannel);

// ══════════════════════════════════════════════════════════════
// TWITCH HELIX API + EVENTSUB + MODERATOR PERMISSIONS
// ══════════════════════════════════════════════════════════════
const TWITCH_CLIENT_ID     = process.env.TWITCH_CLIENT_ID     || 'ka8fa77cay5p9q8vfc708s3n3lheme';
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || 'kgvfme6pyizzaobcviwlo91w3dn6ja';
const TWITCH_REDIRECT_URI  = process.env.TWITCH_REDIRECT_URI  || `https://${process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000'}/twitch/callback`;
// Scopes for the moderator token (snowier_).
// channel:manage:* scopes work for moderators and editors too —
// Twitch allows moderators to create/manage polls and predictions via these scopes.
// moderator:read:predictions does NOT exist as a valid scope.
const TWITCH_SCOPES = [
  'channel:read:redemptions',
  'channel:manage:redemptions',
  'channel:read:polls',
  'channel:manage:polls',
  'channel:read:predictions',
  'channel:manage:predictions',
  'chat:read',
  'chat:edit',
].join(' ');

// ── Token state ──────────────────────────────────────────────
let twitchToken = { access_token: null, refresh_token: null, broadcaster_id: null, broadcaster_login: null, mod_id: null, mod_login: null };
// Separate broadcaster token — Helix API actions (predictions/polls/channel points)
// require broadcaster_id == token owner's ID, so the broadcaster must authorize separately.
let broadcasterToken = { access_token: null, refresh_token: null, broadcaster_id: null, broadcaster_login: null };
let modPermTokens = new Set(); // device tokens with moderator panel access

function loadTwitchToken() {
  try {
    if (!fs.existsSync(TWITCH_FILE)) return;
    twitchToken = { ...twitchToken, ...JSON.parse(fs.readFileSync(TWITCH_FILE, 'utf8')) };
    console.log(`[TWITCH-MOD] loaded mod token for: ${twitchToken.mod_login}`);
    if (twitchToken.access_token) connectEventSub();
  } catch (e) { console.warn('[TWITCH-MOD] could not load token:', e.message); }
}
function saveTwitchToken() {
  try { fs.writeFileSync(TWITCH_FILE, JSON.stringify(twitchToken), 'utf8'); } catch (e) { console.warn('[TWITCH-MOD] could not save token:', e.message); }
}
function loadBroadcasterToken() {
  try {
    if (!fs.existsSync(TWITCH_BCAST_FILE)) return;
    broadcasterToken = { ...broadcasterToken, ...JSON.parse(fs.readFileSync(TWITCH_BCAST_FILE, 'utf8')) };
    console.log(`[TWITCH-MOD] loaded broadcaster token for: ${broadcasterToken.broadcaster_login}`);
  } catch (e) { console.warn('[TWITCH-MOD] could not load broadcaster token:', e.message); }
}
function saveBroadcasterToken() {
  try { fs.writeFileSync(TWITCH_BCAST_FILE, JSON.stringify(broadcasterToken), 'utf8'); } catch (e) { console.warn('[TWITCH-MOD] could not save broadcaster token:', e.message); }
}
function loadModPerms() {
  try {
    if (!fs.existsSync(MODPERMS_FILE)) return;
    const data = JSON.parse(fs.readFileSync(MODPERMS_FILE, 'utf8'));
    modPermTokens = new Set(data.deviceTokens || []);
    console.log(`[TWITCH-MOD] loaded ${modPermTokens.size} mod-perm tokens`);
  } catch (e) { console.warn('[TWITCH-MOD] could not load modperms:', e.message); }
}
function saveModPerms() {
  try { fs.writeFileSync(MODPERMS_FILE, JSON.stringify({ deviceTokens: [...modPermTokens] }), 'utf8'); } catch (e) { console.warn('[TWITCH-MOD] could not save modperms:', e.message); }
}

// ── OAuth helpers ────────────────────────────────────────────
async function refreshTwitchToken() {
  if (!twitchToken.refresh_token) throw new Error('No mod refresh_token stored');
  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: twitchToken.refresh_token, client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET }),
  });
  if (!res.ok) throw new Error(`Mod token refresh failed: ${res.status}`);
  const data = await res.json();
  twitchToken.access_token = data.access_token;
  if (data.refresh_token) twitchToken.refresh_token = data.refresh_token;
  saveTwitchToken();
  console.log('[TWITCH-MOD] mod token refreshed');
}

async function refreshBroadcasterToken() {
  if (!broadcasterToken.refresh_token) throw new Error('No broadcaster refresh_token stored');
  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: broadcasterToken.refresh_token, client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET }),
  });
  if (!res.ok) throw new Error(`Broadcaster token refresh failed: ${res.status}`);
  const data = await res.json();
  broadcasterToken.access_token = data.access_token;
  if (data.refresh_token) broadcasterToken.refresh_token = data.refresh_token;
  saveBroadcasterToken();
  console.log('[TWITCH-MOD] broadcaster token refreshed');
}

// twitchApi uses the broadcaster token by default (Helix actions require
// broadcaster_id == token owner), but accepts an explicit token override
// for EventSub subscription calls which use the mod token.
async function twitchApi(method, path, body, tokenOverride) {
  const tok = tokenOverride || broadcasterToken;
  if (!tok.access_token) throw new Error('Broadcaster not authenticated — ask the streamer to authorize via /twitch/broadcaster-auth');
  const doRequest = async (t) => fetch(`https://api.twitch.tv/helix${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${t.access_token}`, 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let res = await doRequest(tok);
  if (res.status === 401) {
    if (tok === broadcasterToken) await refreshBroadcasterToken();
    else await refreshTwitchToken();
    res = await doRequest(tok);
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Twitch API ${method} ${path} → ${res.status}: ${text}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

// ── EventSub WebSocket ───────────────────────────────────────
let eventSubWs = null;
let eventSubSessionId = null;
let eventSubReconnectUrl = null;
let eventSubPingTimer = null;

function connectEventSub(url) {
  if (eventSubWs) { try { eventSubWs.close(); } catch {} }
  if (eventSubPingTimer) clearInterval(eventSubPingTimer);
  const wsUrl = url || 'wss://eventsub.wss.twitch.tv/ws';
  const EventSubWS = require('ws');
  eventSubWs = new EventSubWS(wsUrl);

  eventSubWs.on('open', () => console.log('[EVENTSUB] connected'));
  eventSubWs.on('close', () => {
    console.log('[EVENTSUB] disconnected — will reconnect in 30s');
    if (eventSubPingTimer) clearInterval(eventSubPingTimer);
    setTimeout(() => { if (twitchToken.access_token) connectEventSub(); }, 30000);
  });
  eventSubWs.on('error', e => console.warn('[EVENTSUB] error:', e.message));
  eventSubWs.on('message', raw => {
    try {
      const msg = JSON.parse(raw);
      const type = msg.metadata?.message_type;

      if (type === 'session_welcome') {
        eventSubSessionId = msg.payload.session.id;
        console.log(`[EVENTSUB] session ready: ${eventSubSessionId}`);
        subscribeEventSub();
        eventSubPingTimer = setInterval(() => {
          if (eventSubWs?.readyState === 1) {
            // WS protocol-level ping — prevents Railway's proxy from killing
            // the connection as "idle" (same approach used for the TTS IRC socket)
            try { eventSubWs.ping(); } catch {}
          }
        }, 20000);
      } else if (type === 'session_reconnect') {
        console.log('[EVENTSUB] server requested reconnect');
        connectEventSub(msg.payload.session.reconnect_url);
      } else if (type === 'notification') {
        handleEventSubNotification(msg.payload);
      } else if (type === 'session_keepalive') {
        // no-op, expected keepalive from Twitch
      }
    } catch (e) { console.warn('[EVENTSUB] message parse error:', e.message); }
  });
}

async function subscribeEventSub() {
  const bid = broadcasterToken.broadcaster_id;
  if (!bid || !eventSubSessionId) {
    console.log('[EVENTSUB] skipping subscription — broadcaster_id not set');
    return;
  }

  // Delete any existing subscriptions first to avoid "already exists" errors
  try {
    const existing = await twitchApi('GET', `/eventsub/subscriptions?status=enabled`, null, twitchToken);
    for (const sub of existing?.data || []) {
      try {
        await twitchApi('DELETE', `/eventsub/subscriptions?id=${sub.id}`, null, twitchToken);
        console.log(`[EVENTSUB] deleted old subscription: ${sub.type}`);
      } catch {}
    }
  } catch (e) {
    console.warn('[EVENTSUB] could not clean up old subscriptions:', e.message);
  }

  // Redemption events: use mod token (channel:read:redemptions scope)
  const modTokenTypes = [
    'channel.channel_points_custom_reward_redemption.add',
    'channel.channel_points_custom_reward_redemption.update',
  ];
  // Poll/prediction events: use broadcaster token (channel:read:polls/predictions scope)
  const broadcasterTokenTypes = [
    'channel.poll.begin', 'channel.poll.progress', 'channel.poll.end',
    'channel.prediction.begin', 'channel.prediction.progress',
    'channel.prediction.lock', 'channel.prediction.end',
  ];

  for (const type of modTokenTypes) {
    try {
      await twitchApi('POST', '/eventsub/subscriptions', {
        type, version: '1',
        condition: { broadcaster_user_id: bid },
        transport: { method: 'websocket', session_id: eventSubSessionId },
      }, twitchToken);
      console.log(`[EVENTSUB] subscribed (mod token): ${type}`);
    } catch (e) {
      if (!e.message.includes('already exists')) console.warn(`[EVENTSUB] failed: ${type}:`, e.message);
    }
  }

  for (const type of broadcasterTokenTypes) {
    if (!broadcasterToken.access_token) {
      console.log(`[EVENTSUB] skipping ${type} — broadcaster not authenticated yet`);
      continue;
    }
    try {
      await twitchApi('POST', '/eventsub/subscriptions', {
        type, version: '1',
        condition: { broadcaster_user_id: bid },
        transport: { method: 'websocket', session_id: eventSubSessionId },
      }); // no tokenOverride = uses broadcasterToken by default
      console.log(`[EVENTSUB] subscribed (broadcaster token): ${type}`);
    } catch (e) {
      if (!e.message.includes('already exists')) console.warn(`[EVENTSUB] failed: ${type}:`, e.message);
    }
  }

  // On every EventSub (re)connect: sync the cache with API truth where possible.
  //   - For rewards we can access (our Client-ID): replace their cache entries
  //     with fresh UNFULFILLED data from the API, removing any stale fulfilled items.
  //   - For rewards we can't access (403, created via Twitch Dashboard): keep their
  //     existing EventSub-delivered entries — the user can still see and dismiss them.
  //     These may be stale after a disconnect window, but that's the only option since
  //     the API won't give us their state.
  if (broadcasterToken.access_token && bid) {
    setTimeout(async () => {
      try {
        const rewardsData = await twitchApi('GET', `/channel_points/custom_rewards?broadcaster_id=${bid}`);
        for (const r of rewardsData?.data || []) {
          try {
            const rd = await twitchApi('GET', `/channel_points/custom_rewards/redemptions?broadcaster_id=${bid}&reward_id=${r.id}&status=UNFULFILLED&first=50`);
            // API access confirmed — replace all cache entries for this reward
            // with the authoritative UNFULFILLED list (removes fulfilled/stale ones).
            redemptionsCache = redemptionsCache.filter(c => c.reward?.id !== r.id);
            for (const item of rd?.data || []) {
              const data = { id: item.id, status: item.status, user: item.user_name, userId: item.user_id, reward: { id: item.reward.id, title: item.reward.title, cost: item.reward.cost }, input: item.user_input, redeemedAt: item.redeemed_at };
              if (!redemptionsCache.find(c => c.id === data.id)) redemptionsCache.push(data);
            }
          } catch (e) {
            if (e.message?.includes('403')) {
              // No API access (reward not ours) — keep existing EventSub entries as-is.
              // They may be stale after a disconnect but user can dismiss them manually.
            } else {
              console.warn(`[TWITCH-MOD] preload failed for reward ${r.id}:`, e.message);
            }
          }
        }
        console.log(`[TWITCH-MOD] cache synced after EventSub reconnect: ${redemptionsCache.length} items`);
        broadcastToModClients({ event: 'twitch:redemptions_list', data: redemptionsCache });
      } catch (e) { console.warn('[TWITCH-MOD] cache sync failed:', e.message); }
    }, 2000);
  }
}

let currentPredictionCache = null;
let redemptionsCache = [];

function handleEventSubNotification(payload) {
  const type = payload.subscription?.type;
  const event = payload.event;
  let panelEvent = null;

  if (type?.startsWith('channel.channel_points_custom_reward_redemption')) {
    const data = {
      id: event.id,
      // EventSub sends lowercase ('fulfilled','canceled','unfulfilled') but Helix API
      // and our own code use uppercase — normalise here so comparisons are consistent.
      status: event.status?.toUpperCase(),
      user: event.user_name, userId: event.user_id,
      reward: { id: event.reward.id, title: event.reward.title, cost: event.reward.cost },
      input: event.user_input, redeemedAt: event.redeemed_at,
    };
    if (data.status === 'CANCELED' || data.status === 'FULFILLED') {
      redemptionsCache = redemptionsCache.filter(r => r.id !== data.id);
    } else {
      const idx = redemptionsCache.findIndex(r => r.id === data.id);
      if (idx >= 0) redemptionsCache[idx] = data;
      else redemptionsCache.unshift(data);
      if (redemptionsCache.length > 100) redemptionsCache.length = 100;
    }
    panelEvent = { event: 'twitch:redemption', data };
  } else if (type?.startsWith('channel.poll')) {
    panelEvent = { event: 'twitch:poll', subtype: type.split('.').pop(), data: event };
  } else if (type?.startsWith('channel.prediction')) {
    // Cache prediction so we can map outcome ID → index for IRC resolve
    if (['ACTIVE','LOCKED'].includes(event.status)) {
      currentPredictionCache = event;
    } else {
      currentPredictionCache = null;
    }
    panelEvent = { event: 'twitch:prediction', subtype: type.split('.').pop(), data: event };
  }

  if (panelEvent) broadcastToModClients(panelEvent);
}

function broadcastToModClients(msg) {
  const str = JSON.stringify(msg);
  for (const [, session] of sessions) {
    if (modPermTokens.has(session.deviceToken) && session.ws?.readyState === 1) {
      try { session.ws.send(str); } catch {}
    }
  }
}

// ── Twitch API action handlers (called from panel WS events) ─
// Sends a Twitch chat command via the existing IRC connection.
// This is how OldBoty/ModBoty work — /prediction and /poll are mod-level
// chat commands, so a moderator account can invoke them without needing
// the broadcaster to authorize a separate OAuth token.
function sendChatCommand(command) {
  if (!twitchWs || twitchWs.readyState !== WebSocketClient.OPEN) {
    console.warn(`[TWITCH-MOD] IRC not connected (readyState=${twitchWs?.readyState}) — cannot send: ${command}`);
    throw new Error('IRC не подключён — проверь настройки TTS-канала');
  }
  const fullMsg = `PRIVMSG #${twitchChannel} :${command}`;
  console.log(`[TWITCH-MOD] IRC → #${twitchChannel}: ${command}`);
  twitchWs.send(fullMsg);
}

async function handleTwitchAction(msg, session, ws) {
  if (!modPermTokens.has(session?.deviceToken)) {
    ws.send(JSON.stringify({ event: 'twitch:error', message: 'No moderator access' }));
    return;
  }
  try {
    let result = null;
    switch (msg.event) {
      // ── Channel point redemptions ──
      case 'twitch:approve_redemption':
      case 'twitch:reject_redemption':
      case 'twitch:get_redemptions':
      case 'twitch:get_rewards': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        if (msg.event === 'twitch:approve_redemption' || msg.event === 'twitch:reject_redemption') {
          const newStatus = msg.event === 'twitch:approve_redemption' ? 'FULFILLED' : 'CANCELED';
          try {
            result = await twitchApi('PATCH', `/channel_points/custom_rewards/redemptions?broadcaster_id=${bid}&reward_id=${msg.rewardId}&id=${msg.redemptionId}`, { status: newStatus });
          } catch (e) {
            if (e.message.includes('403')) {
              // Reward was not created by our app — can't manage via API.
              // Remove from our cache anyway so the mod can dismiss it from the panel.
              redemptionsCache = redemptionsCache.filter(r => r.id !== msg.redemptionId);
              broadcastToModClients({ event: 'twitch:redemption', data: { id: msg.redemptionId, status: newStatus } });
              ws.send(JSON.stringify({ event: 'twitch:action_ok', action: msg.event, managedLocally: true }));
              return;
            }
            throw e;
          }
        } else if (msg.event === 'twitch:get_redemptions') {
          console.log(`[TWITCH-MOD] get_redemptions: rewardId=${msg.rewardId}`);
          if (msg.rewardId) {
            result = await twitchApi('GET', `/channel_points/custom_rewards/redemptions?broadcaster_id=${bid}&reward_id=${msg.rewardId}&status=UNFULFILLED&first=50`);
            ws.send(JSON.stringify({ event: 'twitch:redemptions_list', data: result?.data || [] }));
          } else {
            // EventSub cache is the authoritative source — works for ALL rewards regardless
            // of which app created them (API returns 403 for rewards not created by our Client-ID).
            // We start with the cache and supplement with API results where accessible.
            const merged = [...redemptionsCache];
            try {
              const rewardsData = await twitchApi('GET', `/channel_points/custom_rewards?broadcaster_id=${bid}`);
              const rewards = rewardsData?.data || [];
              console.log(`[TWITCH-MOD] found ${rewards.length} total rewards`);
              for (const r of rewards) {
                try {
                  const rd = await twitchApi('GET', `/channel_points/custom_rewards/redemptions?broadcaster_id=${bid}&reward_id=${r.id}&status=UNFULFILLED&first=50`);
                  for (const item of (rd?.data || [])) {
                    const d = { id: item.id, status: item.status, user: item.user_name, userId: item.user_id, reward: { id: item.reward.id, title: item.reward.title, cost: item.reward.cost }, input: item.user_input, redeemedAt: item.redeemed_at };
                    if (!merged.find(c => c.id === d.id)) merged.push(d);
                  }
                } catch (e) {
                  // 403 = reward created by another app — silently skip, EventSub still delivers events for it
                  if (!e.message.includes('403')) console.warn(`[TWITCH-MOD] failed to get redemptions for reward ${r.id}:`, e.message);
                }
              }
            } catch (e) {
              console.warn('[TWITCH-MOD] could not fetch rewards list:', e.message);
            }
            console.log(`[TWITCH-MOD] total unfulfilled redemptions: ${merged.length} (${redemptionsCache.length} from EventSub cache)`);
            ws.send(JSON.stringify({ event: 'twitch:redemptions_list', data: merged }));
          }
          return;
        } else if (msg.event === 'twitch:get_rewards') {
          result = await twitchApi('GET', `/channel_points/custom_rewards?broadcaster_id=${bid}`);
          console.log(`[TWITCH-MOD] get_rewards: found ${result?.data?.length ?? 'error'} rewards`);
          ws.send(JSON.stringify({ event: 'twitch:rewards_list', data: result?.data || [] }));
          return;
        }
        break;
      }

      // ── Current prediction state ──
      case 'twitch:get_prediction': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        console.log(`[TWITCH-MOD] get_prediction: bid=${bid}`);
        const data = await twitchApi('GET', `/predictions?broadcaster_id=${bid}&first=1`);
        const pred = data?.data?.[0];
        console.log(`[TWITCH-MOD] prediction: status=${pred?.status} outcomes=${JSON.stringify(pred?.outcomes?.map(o=>({id:o.id,title:o.title,pts:o.channel_points})))}`);
        const active = (data?.data || []).find(p => ['ACTIVE','LOCKED'].includes(p.status));
        if (active) {
          currentPredictionCache = active;
          ws.send(JSON.stringify({ event: 'twitch:prediction', subtype: 'current', data: active }));
        } else {
          ws.send(JSON.stringify({ event: 'twitch:prediction_none' }));
        }
        return;
      }

      // ── Polls: Helix API with broadcaster token ──
      case 'twitch:create_poll': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        result = await twitchApi('POST', '/polls', {
          broadcaster_id: bid,
          title: msg.title,
          choices: (msg.choices || []).map(t => ({ title: t })),
          duration: msg.duration || 60,
        });
        break;
      }
      case 'twitch:end_poll': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        result = await twitchApi('PATCH', '/polls', {
          broadcaster_id: bid,
          id: msg.pollId,
          status: msg.status || 'TERMINATED',
        });
        break;
      }

      // ── Predictions: Helix API with broadcaster token ──
      case 'twitch:create_prediction': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        result = await twitchApi('POST', '/predictions', {
          broadcaster_id: bid,
          title: msg.title,
          outcomes: (msg.outcomes || []).map(t => ({ title: t })),
          prediction_window: Math.min(1800, Math.max(30, parseInt(msg.window) || 120)),
        });
        break;
      }
      case 'twitch:lock_prediction': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        result = await twitchApi('PATCH', '/predictions', {
          broadcaster_id: bid,
          id: msg.predictionId,
          status: 'LOCKED',
        });
        break;
      }
      case 'twitch:resolve_prediction': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        result = await twitchApi('PATCH', '/predictions', {
          broadcaster_id: bid,
          id: msg.predictionId,
          status: 'RESOLVED',
          winning_outcome_id: msg.winningOutcomeId,
        });
        break;
      }
      case 'twitch:cancel_prediction': {
        const bid = broadcasterToken.broadcaster_id;
        if (!bid) throw new Error('Стример должен авторизоваться в админке');
        result = await twitchApi('PATCH', '/predictions', {
          broadcaster_id: bid,
          id: msg.predictionId,
          status: 'CANCELED',
        });
        break;
      }
      case 'twitch:resync_eventsub': {
        // Mod-triggered EventSub reconnect — useful when pending redemptions
        // were missed during a disconnect window. Reconnecting forces a fresh
        // EventSub session; Twitch sometimes replays recent events on reconnect.
        console.log('[EVENTSUB] resync requested by mod client');
        connectEventSub();
        ws.send(JSON.stringify({ event: 'twitch:action_ok', action: msg.event }));
        return; // skip the generic action_ok below
      }
    }
    ws.send(JSON.stringify({ event: 'twitch:action_ok', action: msg.event, data: result }));
  } catch (e) {
    console.warn(`[TWITCH-MOD] action ${msg.event} failed:`, e.message);
    ws.send(JSON.stringify({ event: 'twitch:error', message: e.message }));
  }
}

loadTwitchToken();
loadBroadcasterToken();
loadModPerms();

// ── Graceful shutdown ───────────────────────────────────────
// Railway sends SIGTERM to the OLD deployment when a new one finishes
// deploying, by default with 0 seconds grace period — without a handler,
// Node exits with a non-zero code on SIGTERM, which Railway then reports
// as "Crashed" even though this is completely normal deploy-cycle
// behavior, not an actual failure. This explains the exact pattern
// observed earlier: the brand new deployment is always fine, but the
// deployment being replaced gets marked Crashed with empty logs, because
// the kill happens right after all the useful startup logging already
// ran — there's nothing left to log about the kill itself by the time it
// arrives.
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SHUTDOWN] received ${signal} — this is normal Railway deploy-cycle behavior (replacing this deployment with a new one), not an actual crash`);
  try {
    clearTimeout(saveTimer);
    saveScene();
    console.log('[SHUTDOWN] scene flushed to disk');
  } catch (e) {
    console.log('[SHUTDOWN] scene flush failed:', e.message);
  }
  // Give connected clients a clean close rather than an abrupt drop.
  for (const client of wss.clients) {
    try { client.close(1001, 'server restarting'); } catch {}
  }
  server.close(() => {
    console.log('[SHUTDOWN] server closed cleanly, exiting with code 0');
    process.exit(0);
  });
  // Safety net: Railway gives 0 seconds by default, so this almost never
  // gets a chance to fire, but if it does (longer grace period configured),
  // don't hang forever waiting for connections to close on their own.
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, () => console.log(`Server on port ${PORT}`));
