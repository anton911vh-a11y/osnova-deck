export const PWA_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="108" y2="108" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0C1733"/><stop offset="52%" stop-color="#132552"/><stop offset="100%" stop-color="#081024"/></linearGradient>
<linearGradient id="ch" x1="22" y1="35" x2="86" y2="76" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8"/><stop offset="48%" stop-color="#2563EB"/><stop offset="100%" stop-color="#1D4ED8"/></linearGradient>
</defs>
<rect width="108" height="108" rx="22" fill="url(#bg)"/>
<rect x="28" y="22" width="15" height="11" rx="2.6" fill="#38BDF8"/>
<rect x="46" y="18.5" width="16" height="14.5" rx="2.8" fill="#6366F1"/>
<rect x="65" y="22" width="15" height="11" rx="2.6" fill="#2DD4BF"/>
<rect x="21" y="35.5" width="66" height="39.5" rx="7" fill="url(#ch)"/>
<rect x="28.5" y="41" width="51" height="28.5" rx="4" fill="#09101F"/>
<circle cx="73.5" cy="46.2" r="2.2" fill="#34D399"/>
<path d="M37.5,49 L46,55.2 L37.5,61.4" fill="none" stroke="#BAE6FD" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
<rect x="50.5" y="59.4" width="13.5" height="3.4" rx="1.7" fill="#34D399"/>
<path d="M48,75 H60 L62.5,81 H45.5 Z" fill="#1E40AF"/>
<rect x="34" y="80" width="40" height="5" rx="2.5" fill="#38BDF8"/>
</svg>`;

export const PWA_MANIFEST = JSON.stringify({
  name: "OSnova-deck",
  short_name: "OSnova-deck",
  start_url: "/",
  display: "standalone",
  background_color: "#0C1733",
  theme_color: "#0C1733",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
}, null, 2);

export const PWA_SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
`;

export const WEB_CLIENT_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" />
<meta name="theme-color" content="#0C1733" />
<link rel="icon" type="image/svg+xml" href="/icon.svg" />
<link rel="manifest" href="/manifest.webmanifest" />
<title>OSnova-deck</title>
<style>
:root{color-scheme:dark;--bg:#0F0F10;--card:#18191E;--line:#262832;--text:#F3F4F6;--muted:#8C91A0;--accent:#91A9FF;--ok:#34D399;--warn:#FBBF24;--err:#F87171}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif}
button,input,select,textarea{font:inherit;color:inherit}
.app{display:flex;flex-direction:column;height:100dvh;max-width:860px;margin:0 auto}
.top{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--line);background:#121317}
.top select,.btn{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px 10px;cursor:pointer}
.btn.primary{background:var(--accent);color:#0D1326;border-color:transparent;font-weight:600}
.btn.ok{border-color:#235340;color:var(--ok)}
.btn.danger{border-color:#5E272A;color:var(--err)}
.btn.inline-x{padding:0 4px;border:none;background:transparent;color:var(--muted)}
.grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.main{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px}
.chat-item{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;cursor:pointer}
.chat-item:hover{background:#21232B}
.msg{padding:10px 12px;border-radius:14px;max-width:92%;white-space:pre-wrap;word-break:break-word}
.msg.user{align-self:flex-end;background:#23283B;border:1px solid #323956}
.msg.assistant{align-self:flex-start;background:transparent;max-width:100%;padding:4px 2px}
.msg.thinking{font-size:13px;color:var(--muted);border-left:2px solid var(--line);padding-left:10px}
.tool{font-size:13px;background:#14151A;border:1px solid var(--line);border-radius:10px;padding:8px 10px}
.tool pre,pre.code{background:#121318;border:1px solid var(--line);border-radius:8px;padding:8px;overflow:auto;font:12.5px/1.4 ui-monospace,monospace}
.composer{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-top:1px solid var(--line);background:#121317}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
textarea{width:100%;resize:none;min-height:44px;max-height:140px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px}
input[type=text],input[type=password],input[type=email]{width:100%;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:9px 12px}
.muted{color:var(--muted);font-size:12.5px}
.pill{font-size:12px;padding:3px 8px;border-radius:999px;background:#23252F;border:1px solid var(--line);display:inline-flex;align-items:center;gap:4px}
.thumb-wrap{position:relative;display:inline-block;width:58px;height:58px;border-radius:10px;overflow:hidden;border:1px solid var(--line)}
.thumb{width:100%;height:100%;object-fit:cover;display:block}
.thumb-x{position:absolute;top:2px;right:2px;width:18px;height:18px;border-radius:999px;border:none;background:rgba(13,14,18,.82);color:#fff;cursor:pointer;line-height:18px;padding:0;font-size:12px}
.msg-imgs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.msg-img{max-width:240px;max-height:200px;border-radius:10px;object-fit:cover;border:1px solid var(--line);display:block}
.msg-actions{display:flex;gap:6px;margin-top:4px;opacity:.75}
.msg-actions .btn{font-size:11.5px;padding:2px 7px;border-radius:8px}
.note-card{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:10px;background:#1B1F2E;border-left:3px solid var(--accent);font-size:12.5px}
.hidden{display:none!important}
</style>
</head>
<body>
<div class="app" id="app"></div>
<script src="/app.js" defer></script>
</body>
</html>`;

export const WEB_CLIENT_JS = `if ('serviceWorker' in navigator) { navigator.serviceWorker.register('/sw.js').catch(() => {}); }
const TOKEN_KEY = 'od_tokens';
const LEGACY_TOKEN_KEY = 'ad_tokens';
const S = {
  mode: 'chats',
  user: null, accessToken: '', refreshToken: '', hosts: [], hostId: '', agentId: '',
  chats: [], room: null, items: [], options: [], quota: null, notes: [], approvals: [], attachments: [],
  rooms: [], invitations: [], activeRoom: null, roomTab: 'chat', roomTasks: [], roomKnowledge: [],
  roomMessages: [], roomEvents: [], roomWs: null, kbDoc: null, showCreateRoom: false,
  ws: null, rpcId: 0, pending: new Map(), busy: false, prompting: false, err: '',
  pendingQr: null, qrNotice: '', pairMultiUser: false,
  showCodeConnect: false, connectInput: '', connectMultiUser: false,
  showHostAccess: false, hostAccess: null, hostConnectCode: null, hostMemberInput: '',
};

function readInitialQr() {
  try {
    const q = new URLSearchParams(location.search);
    const code = (q.get('code') || '').trim().toUpperCase();
    const pair = (q.get('pair') || '').trim().toUpperCase();
    const host = (q.get('host') || '').trim();
    if (code) S.pendingQr = { kind: 'connect', code, host };
    else if (pair) S.pendingQr = { kind: 'pair', code: pair };
  } catch {}
}

function qrAppDeepLink() {
  if (!S.pendingQr) return '';
  const key = S.pendingQr.kind === 'pair' ? 'pair' : 'code';
  return 'osnova-deck://connect?relay=' + encodeURIComponent(location.origin)
    + '&' + key + '=' + encodeURIComponent(S.pendingQr.code)
    + (S.pendingQr.host ? '&host=' + encodeURIComponent(S.pendingQr.host) : '');
}

function clearQrQueryFromUrl() {
  try {
    if (location.pathname === '/connect' || location.search) history.replaceState(null, '', '/');
  } catch {}
}

function parseWebConnectInput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (/^(?:https?:\\/\\/|osnova-deck:\\/\\/)/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const code = (url.searchParams.get('code') || '').trim().toUpperCase();
      const pair = (url.searchParams.get('pair') || '').trim().toUpperCase();
      const host = (url.searchParams.get('host') || '').trim();
      if (pair) return { kind: 'pair', code: pair };
      if (code) return { kind: 'connect', code, host };
      return null;
    } catch {
      return null;
    }
  }
  return { kind: 'connect', code: trimmed.toUpperCase(), host: '' };
}

async function loadWebHostAccess(withCode = true) {
  if (!S.hostId) return;
  const hostId = encodeURIComponent(S.hostId);
  const acc = await api('/v1/hosts/' + hostId + '/access');
  S.hostAccess = acc.access || null;
  if (withCode) {
    S.hostConnectCode = await api('/v1/hosts/' + hostId + '/connect-code', 'POST', {});
  }
}

async function applyPendingQrConnect() {
  if (!S.pendingQr || !S.user || S.pendingQr.kind !== 'connect') return;
  const { code, host } = S.pendingQr;
  S.pendingQr = null;
  clearQrQueryFromUrl();
  try {
    const res = await api('/v1/hosts/connect', 'POST', { code, ...(host ? { hostId: host } : {}) });
    const h = await api('/v1/hosts'); S.hosts = h.hosts || [];
    const target = S.hosts.find(x => x.id === res.host?.id) || S.hosts[0];
    if (target) {
      S.hostId = target.id;
      const a = (target.agents || []).find(x => x.capabilities?.chat);
      S.agentId = a ? a.id : '';
    }
    S.qrNotice = 'Подключено к компьютеру «' + (res.host?.name || target?.name || 'ПК') + '»';
    S.err = '';
  } catch (e) {
    S.err = e.message || 'Не удалось подключиться по QR-коду';
  }
}
const el = id => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function loadTokens() {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(LEGACY_TOKEN_KEY) || 'null';
    const saved = JSON.parse(raw);
    if (saved && typeof saved.accessToken === 'string') S.accessToken = saved.accessToken;
    if (saved && typeof saved.refreshToken === 'string') S.refreshToken = saved.refreshToken;
  } catch {}
}

function saveTokens(accessToken, refreshToken) {
  S.accessToken = accessToken || '';
  S.refreshToken = refreshToken || '';
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
    if (S.accessToken || S.refreshToken) {
      sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ accessToken: S.accessToken, refreshToken: S.refreshToken }));
    } else {
      sessionStorage.removeItem(TOKEN_KEY);
    }
  } catch {}
}

async function refreshAccessToken() {
  if (!S.refreshToken) return false;
  const r = await fetch('/v1/auth/refresh', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: S.refreshToken }),
  });
  if (!r.ok) {
    saveTokens('', '');
    return false;
  }
  const d = await r.json().catch(() => null);
  if (!d || typeof d.accessToken !== 'string') {
    saveTokens('', '');
    return false;
  }
  saveTokens(d.accessToken, d.refreshToken || S.refreshToken);
  return true;
}

async function api(path, method = 'GET', body, retried = false) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (S.accessToken) headers['Authorization'] = 'Bearer ' + S.accessToken;
  const r = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && !retried && S.refreshToken && path !== '/v1/auth/refresh' && path !== '/v1/auth/login') {
    const refreshed = await refreshAccessToken();
    if (refreshed) return api(path, method, body, true);
  }
  if (r.status === 204) return {};
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.error?.message || ('HTTP ' + r.status));
  return d;
}

function safeImageMime(mime) {
  return typeof mime === 'string' && /^image\\/(?:png|jpe?g|gif|webp|bmp)$/i.test(mime) ? mime : 'image/jpeg';
}

function isRasterImageMime(mime) {
  return typeof mime === 'string' && /^image\\/(?:png|jpe?g|gif|webp|bmp)$/i.test(mime);
}

function rejectPendingRpcs(message) {
  for (const p of S.pending.values()) {
    try { p.rej(new Error(message)); } catch {}
  }
  S.pending.clear();
}

let renderTimer = null;
function scheduleRender(delay = 32) {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render();
  }, delay);
}

function rpc(method, params = {}) {
  return new Promise((res, rej) => {
    if (!S.ws || S.ws.readyState !== 1) return rej(new Error('Нет соединения с агентом'));
    const id = ++S.rpcId;
    const t = setTimeout(() => { S.pending.delete(id); rej(new Error('Таймаут запроса')); }, 120000);
    S.pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
    S.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

function connectWs() {
  if (S.wsReconnectTimer) { clearTimeout(S.wsReconnectTimer); S.wsReconnectTimer = null; }
  if (S.ws) { const old = S.ws; S.ws = null; rejectPendingRpcs('Соединение переподключается'); try { old.close(); } catch {} }
  if (!S.hostId || !S.agentId) return render();
  const hostId = S.hostId;
  const agentId = S.agentId;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/v1/acp/' + encodeURIComponent(hostId) + '/' + encodeURIComponent(agentId));
  S.ws = ws;
  ws.onopen = async () => {
    if (S.ws !== ws) return;
    S.wsAttempts = 0;
    try {
      await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'osnova-deck-pwa', version: '1.0' } });
      if (S.ws !== ws) return;
      const [listRes, optRes, permRes] = await Promise.all([
        rpc('x/chats/list', {}),
        rpc('x/chats/options', {}).catch(() => ({})),
        rpc('x/permissions', {}).catch(() => null),
      ]);
      if (S.ws !== ws) return;
      S.chats = listRes.chats || [];
      if (optRes.configOptions) S.options = optRes.configOptions;
      if (optRes.quota) S.quota = optRes.quota;
      if (permRes && Array.isArray(permRes.permissions)) {
        S.approvals = permRes.permissions.map(p => ({ id: p.id, method: 'session/request_permission', params: p.params }));
      }
      if (S.room && S.room.sessionId && !S.prompting) {
        const reopenId = S.room.sessionId;
        const reopened = await rpc('x/chats/open', { chatId: reopenId }).catch(() => null);
        if (S.ws === ws && reopened && S.room && S.room.sessionId === reopenId) {
          applyOpenedRoom(reopened);
        }
      }
      S.err = '';
    } catch (e) {
      if (S.ws !== ws) return;
      S.err = e.message;
    }
    render();
  };
  ws.onmessage = ev => {
    if (S.ws !== ws) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id !== undefined && !m.method) {
      const p = S.pending.get(m.id); S.pending.delete(m.id);
      if (p) { m.error ? p.rej(new Error(m.error.message || 'ACP error')) : p.res(m.result); }
      return;
    }
    if (m.method === 'session/update' && S.room && m.params?.sessionId === S.room.sessionId) {
      const u = m.params.update || {};
      if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
        const role = u.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'assistant';
        const txt = u.content?.text || '';
        const last = S.items[S.items.length - 1];
        if (last && last.role === role) last.text += txt; else S.items.push({ role, text: txt });
        scheduleRender();
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        const idx = S.items.findIndex(x => x.toolId === u.toolCallId);
        const cur = idx >= 0 ? S.items[idx] : { role: 'tool', toolId: u.toolCallId, title: u.title || 'Tool', status: '', detail: '' };
        if (u.title) cur.title = u.title; if (u.status) cur.status = u.status;
        if (idx < 0) S.items.push(cur);
        scheduleRender();
      } else if (u.sessionUpdate === 'quota_update' && u.quota) {
        S.quota = u.quota;
        scheduleRender();
      }
    } else if (m.method === 'session/request_permission') {
      if (!S.approvals.some(x => x.id === m.id)) S.approvals.push(m);
      render();
    } else if (m.method === 'x/permission/resolved') {
      const rid = m.params?.id;
      if (rid) { S.approvals = S.approvals.filter(x => x.id !== rid); render(); }
    }
  };
  ws.onclose = ev => {
    if (S.ws !== ws) return;
    S.ws = null;
    rejectPendingRpcs('Соединение с агентом потеряно');
    render();
    if (ev && ev.code === 1008) return;
    if (S.hostId === hostId && S.agentId === agentId) {
      const delay = Math.min(10000, 1500 * Math.pow(2, Math.min(3, S.wsAttempts || 0)));
      S.wsAttempts = (S.wsAttempts || 0) + 1;
      S.wsReconnectTimer = setTimeout(() => {
        S.wsReconnectTimer = null;
        if (!S.ws && S.hostId === hostId && S.agentId === agentId) connectWs();
      }, delay);
    }
  };
}

function disconnectRoomWs() {
  if (S.roomWsReconnectTimer) { clearTimeout(S.roomWsReconnectTimer); S.roomWsReconnectTimer = null; }
  if (S.roomWs) { const old = S.roomWs; S.roomWs = null; try { old.close(); } catch {} }
}

function connectRoomWs(roomId) {
  disconnectRoomWs();
  if (!roomId) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/v1/rooms/' + encodeURIComponent(roomId) + '/stream');
  S.roomWs = ws;
  ws.onopen = () => {
    if (S.roomWs === ws) S.roomWsAttempts = 0;
  };
  ws.onmessage = ev => {
    try {
      const m = JSON.parse(ev.data);
      if (m && m.type && m.type !== 'connected' && S.activeRoom && S.activeRoom.id === roomId) {
        loadRoomDetail(roomId, false);
      }
    } catch {}
  };
  ws.onclose = ev => {
    if (S.roomWs !== ws) return;
    S.roomWs = null;
    if (ev && ev.code === 1008) return;
    if (S.activeRoom && S.activeRoom.id === roomId) {
      const delay = Math.min(15000, 1500 * Math.pow(2, Math.min(3, S.roomWsAttempts || 0)));
      S.roomWsAttempts = (S.roomWsAttempts || 0) + 1;
      S.roomWsReconnectTimer = setTimeout(() => {
        S.roomWsReconnectTimer = null;
        if (!S.roomWs && S.activeRoom && S.activeRoom.id === roomId) connectRoomWs(roomId);
      }, delay);
    }
  };
}

async function loadRoomsList() {
  const [rRes, iRes] = await Promise.all([
    api('/v1/rooms'),
    api('/v1/rooms/invitations').catch(() => ({ invitations: [] })),
  ]);
  S.rooms = rRes.rooms || [];
  S.invitations = iRes.invitations || [];
  render();
}

async function loadRoomDetail(roomId, openSocket = true) {
  try {
    const rRes = await api('/v1/rooms/' + encodeURIComponent(roomId));
    S.activeRoom = rRes.room;
    const [tRes, kRes, mRes, eRes] = await Promise.all([
      api('/v1/rooms/' + encodeURIComponent(roomId) + '/tasks').catch(() => ({ tasks: [] })),
      api('/v1/rooms/' + encodeURIComponent(roomId) + '/knowledge').catch(() => ({ entries: [] })),
      api('/v1/rooms/' + encodeURIComponent(roomId) + '/messages?limit=100').catch(() => ({ messages: [] })),
      api('/v1/rooms/' + encodeURIComponent(roomId) + '/events?limit=100').catch(() => ({ events: [] })),
    ]);
    S.roomTasks = tRes.tasks || [];
    S.roomKnowledge = kRes.entries || [];
    S.roomMessages = mRes.messages || [];
    S.roomEvents = eRes.events || [];
    if (openSocket) connectRoomWs(roomId);
    S.err = '';
  } catch (e) { S.err = e.message; }
  render();
}

function myWebRoomRole(r) {
  if (!r || !S.user) return '';
  if (r.ownerId === S.user.id) return 'owner';
  const m = (r.members || []).find(x => x.userId === S.user.id);
  return m ? m.role : '';
}

function renderRoomsView() {
  let html = '';
  if (S.err) html += '<div class="card" style="border-color:#5E272A;color:var(--err)">' + esc(S.err) + '</div>';
  if (!S.activeRoom) {
    html += '<div class="row"><button class="btn primary" data-action="web-room-create-toggle">+ Создать комнату</button><button class="btn" data-action="web-rooms-refresh">Обновить</button></div>';
    if (S.showCreateRoom) {
      const hostOpts = S.hosts.map(h => '<option value="' + esc(h.id) + '">' + esc(h.name) + '</option>').join('');
      html += '<div class="card" style="display:flex;flex-direction:column;gap:8px">'
        + '<input id="wrName" type="text" placeholder="Название комнаты" />'
        + '<input id="wrPath" type="text" placeholder="/path/to/project" />'
        + (hostOpts ? '<select id="wrHost" class="btn">' + hostOpts + '</select>' : '')
        + '<div class="row"><button class="btn primary" data-action="web-room-create-save">Создать</button><button class="btn" data-action="web-room-create-toggle">Отмена</button></div></div>';
    }
    if (S.invitations.length) {
      html += '<div class="muted" style="margin-top:6px">Входящие приглашения</div>';
      S.invitations.forEach(inv => {
        html += '<div class="card"><div class="row"><b>' + esc(inv.roomName) + '</b><span class="grow muted">' + esc(inv.projectPath) + '</span></div>'
          + '<div class="row" style="margin-top:8px"><button class="btn primary" data-action="web-room-join" data-id="' + esc(inv.roomId) + '">Присоединиться</button>'
          + '<button class="btn" data-action="web-room-decline" data-id="' + esc(inv.roomId) + '">Отклонить</button></div></div>';
      });
    }
    if (!S.rooms.length) html += '<div class="muted">Комнат пока нет.</div>';
    S.rooms.forEach(r => {
      html += '<div class="card chat-item" data-action="web-room-open" data-id="' + esc(r.id) + '"><div class="grow"><b>' + esc(r.name) + '</b><div class="muted">' + esc(r.projectPath) + '</div></div><span class="pill">' + esc((r.members || []).length) + ' уч.</span></div>';
    });
    return html;
  }
  const r = S.activeRoom;
  const role = myWebRoomRole(r);
  const canManage = role === 'owner' || role === 'admin';
  const tabs = [['chat', 'Чат'], ['tasks', 'Задачи'], ['knowledge', 'Знания'], ['team', 'Команда'], ['events', 'События']];
  html += '<div class="row"><button class="btn" data-action="web-room-back">‹ Комнаты</button><b class="grow">' + esc(r.name) + '</b><button class="btn" data-action="web-room-refresh">↻</button></div>';
  html += '<div class="row">' + tabs.map(([k, l]) => '<button class="btn' + (S.roomTab === k ? ' primary' : '') + '" data-action="web-room-tab" data-tab="' + k + '">' + l + '</button>').join('') + '</div>';
  if (S.roomTab === 'chat') {
    S.roomMessages.forEach(m => {
      html += '<div class="card"><div class="row"><b>' + esc(m.authorName) + '</b>' + (m.kind === 'agent' ? ' <span class="pill">Агент</span>' : '') + '<span class="grow"></span><span class="muted">' + esc(new Date(m.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })) + '</span></div><div style="white-space:pre-wrap;margin-top:4px">' + esc(m.text) + '</div></div>';
    });
    html += '<div class="card" style="display:flex;flex-direction:column;gap:8px"><textarea id="wrMsg" placeholder="Сообщение команде… (@лидер для автозапуска)"></textarea><div class="row">' + (canManage ? '<label class="muted"><input type="checkbox" id="wrMsgLeader" /> Запустить лидером</label>' : '') + '<span class="grow"></span><button class="btn primary" data-action="web-room-msg-send">Отправить</button></div></div>';
  } else if (S.roomTab === 'tasks') {
    html += '<div class="card" style="display:flex;gap:8px"><input id="wrTaskTitle" type="text" placeholder="Новая задача…" /><button class="btn primary" data-action="web-room-task-add">+</button></div>';
    const top = S.roomTasks.filter(t => !t.parentId);
    top.forEach(t => {
      const subs = S.roomTasks.filter(c => c.parentId === t.id);
      let acts = '';
      if (t.status === 'in_progress') acts = '<button class="btn ok" data-action="web-task-finish" data-id="' + esc(t.id) + '">Завершить</button><button class="btn danger" data-action="web-task-cancel" data-id="' + esc(t.id) + '">Отменить</button>';
      else if (t.status === 'open') acts = '<button class="btn" data-action="web-task-claim" data-id="' + esc(t.id) + '">Взять</button>' + (canManage ? '<button class="btn primary" data-action="web-task-dispatch" data-id="' + esc(t.id) + '">Лидер</button>' : '');
      else if (t.status === 'error' || t.status === 'cancelled') acts = (canManage ? '<button class="btn primary" data-action="web-task-retry" data-id="' + esc(t.id) + '">Повторить</button>' : '');
      html += '<div class="card"><div class="row"><b>' + esc(t.title) + '</b><span class="pill">' + esc(t.status) + '</span></div>'
        + (t.summary ? '<div class="muted" style="margin-top:4px">' + esc(String(t.summary).slice(0, 240)) + '</div>' : '')
        + subs.map(s => '<div class="muted" style="margin-left:12px">↳ ' + esc(s.title) + ' · ' + esc(s.status) + '</div>').join('')
        + (acts ? '<div class="row" style="margin-top:8px">' + acts + '</div>' : '') + '</div>';
    });
  } else if (S.roomTab === 'knowledge') {
    if (S.kbDoc) {
      html += '<div class="card"><div class="row"><b>' + esc(S.kbDoc.title || S.kbDoc.filename) + '</b><span class="grow"></span><button class="btn" data-action="web-kb-close">Закрыть</button></div><pre class="code" style="white-space:pre-wrap;margin-top:8px">' + esc(S.kbDoc.content) + '</pre></div>';
    }
    html += '<div class="card" style="display:flex;flex-direction:column;gap:8px"><input id="wrKbTitle" type="text" placeholder="Заголовок заметки" /><textarea id="wrKbBody" placeholder="Текст (Markdown)…"></textarea><button class="btn primary" data-action="web-kb-save">Сохранить заметку</button></div>';
    S.roomKnowledge.forEach(k => {
      html += '<div class="card"><div class="row"><b>' + esc(k.title || k.filename) + '</b><span class="grow"></span><button class="btn" data-action="web-kb-open" data-file="' + esc(k.filename) + '">Открыть</button>' + (canManage ? '<button class="btn danger" data-action="web-kb-del" data-file="' + esc(k.filename) + '">×</button>' : '') + '</div>' + (k.preview ? '<div class="muted" style="margin-top:4px">' + esc(k.preview) + '</div>' : '') + '</div>';
    });
  } else if (S.roomTab === 'team') {
    (r.team?.members || []).forEach(m => {
      html += '<div class="card"><div class="row"><b>' + esc(m.label || m.id) + '</b><span class="pill">' + esc(m.kind) + '</span>' + (m.model ? '<span class="muted">' + esc(m.model) + '</span>' : '') + '</div></div>';
    });
    html += '<div class="muted">Участники</div>';
    (r.members || []).forEach(m => {
      html += '<div class="card"><div class="row"><b>' + esc(m.displayName || m.email) + '</b><span class="pill">' + esc(m.role) + '</span></div></div>';
    });
  } else {
    S.roomEvents.forEach(ev => {
      html += '<div class="card"><div class="row"><b>' + esc(ev.type) + '</b><span class="muted">' + esc(ev.agent) + '</span><span class="grow"></span><span class="muted">' + esc(new Date(ev.ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })) + '</span></div></div>';
    });
  }
  return html;
}

async function boot() {
  if (!S.pendingQr) readInitialQr();
  loadTokens();
  try {
    const me = await api('/v1/me'); S.user = me.user;
    if (S.pendingQr && S.pendingQr.kind === 'connect') {
      await applyPendingQrConnect();
    }
    if (!S.hosts.length) {
      const h = await api('/v1/hosts'); S.hosts = h.hosts || [];
      const online = S.hosts.find(x => x.online) || S.hosts[0];
      if (online && !S.hostId) { S.hostId = online.id; const a = online.agents.find(x => x.capabilities?.chat); if (a) S.agentId = a.id; }
    }
    connectWs();
  } catch { S.user = null; }
  render();
}

function applyOpenedRoom(r) {
  S.room = r;
  S.options = r.configOptions || S.options;
  if (r.quota) S.quota = r.quota;
  S.notes = r.seedQuote ? [r.seedQuote] : [];
  S.items = (r.messages || []).flatMap(m => {
    const out = [];
    if (m.thinking) out.push({ role: 'thinking', text: m.thinking });
    (m.tools || []).forEach(t => out.push({
      role: 'tool', toolId: t.id, title: t.title || t.name, status: t.status || '',
      detail: [t.input, t.output].filter(Boolean).join('\\n'),
    }));
    if (m.text || (m.images && m.images.length)) out.push({ role: m.role, text: m.text || '', images: m.images || [] });
    return out;
  });
}

async function openChat(id) {
  S.busy = true; S.err = ''; render();
  try {
    const r = await rpc('x/chats/open', { chatId: id });
    applyOpenedRoom(r);
    const perms = await rpc('x/permissions').catch(() => null);
    if (perms && Array.isArray(perms.permissions)) {
      S.approvals = perms.permissions.map(p => ({ id: p.id, method: 'session/request_permission', params: p.params }));
    }
  } catch (e) { S.err = e.message; }
  S.busy = false; render();
}

async function takeoverChat() {
  if (!S.room) return;
  S.busy = true; S.err = ''; render();
  try {
    const r = await rpc('x/chats/takeover', { chatId: S.room.sessionId });
    applyOpenedRoom(r);
  } catch (e) { S.err = e.message; }
  S.busy = false; render();
}

async function forkChat() {
  if (!S.room) return;
  S.busy = true; S.err = ''; render();
  try {
    const r = await rpc('x/chats/fork', { chatId: S.room.sessionId });
    applyOpenedRoom(r);
  } catch (e) { S.err = e.message; }
  S.busy = false; render();
}

async function branchChat(quote, messageText, messageRole) {
  if (!S.room) return;
  S.busy = true; S.err = ''; render();
  try {
    const r = await rpc('x/chats/branch', {
      chatId: S.room.sessionId,
      ...(quote ? { quote } : {}),
      ...(messageText ? { messageText } : {}),
      ...(messageRole ? { messageRole } : {}),
    });
    applyOpenedRoom(r);
  } catch (e) { S.err = e.message; }
  S.busy = false; render();
}

async function createChat() {
  const host = S.hosts.find(x => x.id === S.hostId);
  const agent = host?.agents?.find(x => x.id === S.agentId);
  const cwd = prompt('Папка проекта:', (S.chats[0]?.cwd) || agent?.allowedWorkspaces?.[0] || '');
  if (!cwd) return;
  S.busy = true; render();
  try {
    const r = await rpc('x/chats/new', { cwd });
    S.room = { ...r, title: 'Новый чат' };
    S.options = r.configOptions || S.options;
    if (r.quota) S.quota = r.quota;
    S.items = [];
  } catch (e) { S.err = e.message; }
  S.busy = false; render();
}

async function sendPrompt() {
  const box = el('msgBox');
  const rawTxt = (box?.value || '').trim();
  if ((!rawTxt && !S.attachments.length && !S.notes.length) || !S.room || S.room.readOnly || S.prompting) return;
  const noteBlock = S.notes.map((n, i) => (S.notes.length > 1 ? 'Выделенный фрагмент #' + (i + 1) + ':\\n' : 'Выделенный фрагмент:\\n')
    + String(n).split('\\n').map(l => '> ' + l).join('\\n')).join('\\n\\n');
  const txt = [noteBlock, rawTxt].filter(Boolean).join('\\n\\n');
  const blocks = [];
  if (txt) blocks.push({ type: 'text', text: txt });
  for (const a of S.attachments) {
    if (a.isImage) blocks.push({ type: 'image', data: a.base64, mimeType: a.mime });
    else blocks.push({ type: 'resource', resource: { uri: 'file:///' + encodeURIComponent(a.name), name: a.name, mimeType: a.mime, blob: a.base64 } });
  }
  const imgList = S.attachments.filter(a => a.isImage).map(a => ({ data: a.base64, mimeType: a.mime || 'image/jpeg', name: a.name }));
  const fileLabels = S.attachments.filter(a => !a.isImage).map(a => '[Файл: ' + a.name + ']').join(' ');
  const userText = [txt, fileLabels].filter(Boolean).join('\\n');
  S.items.push({ role: 'user', text: userText, images: imgList });
  box.value = ''; S.attachments = []; S.notes = []; S.prompting = true; render();
  try {
    const res = await rpc('session/prompt', { sessionId: S.room.sessionId, prompt: blocks });
    if (res && res.quota) S.quota = res.quota;
    if (res && res.stopReason === 'error' && res.error) S.err = res.error;
    rpc('x/chats/options', {}).then(o => { if (o && o.quota) { S.quota = o.quota; render(); } }).catch(() => {});
  } catch (e) { S.err = e.message; }
  S.prompting = false; render();
}

async function toggleAuto() {
  if (!S.room) return;
  const next = !S.room.autoApprove;
  await rpc('x/session/auto_approve', { sessionId: S.room.sessionId, enabled: next, all: true });
  S.room.autoApprove = next; render();
}

function answerPerm(idx, optId) {
  const req = S.approvals.splice(idx, 1)[0];
  if (!req || !S.ws) return;
  S.ws.send(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { outcome: optId ? { outcome: 'selected', optionId: optId } : { outcome: 'cancelled' } } }));
  render();
}

function attachFiles(files) {
  const MAX_BYTES = 10 * 1024 * 1024;
  for (const f of files) {
    if (typeof f.size === 'number' && f.size > MAX_BYTES) {
      S.err = 'Файл «' + f.name + '» больше 10 МБ';
      render();
      continue;
    }
    const r = new FileReader();
    r.onload = () => {
      const res = String(r.result || '');
      const b64 = res.slice(res.indexOf(',') + 1);
      const mime = f.type || 'application/octet-stream';
      S.attachments.push({ name: f.name, mime, isImage: isRasterImageMime(mime), base64: b64 });
      render();
    };
    r.readAsDataURL(f);
  }
}

const PRESERVED_INPUT_IDS = ['msgBox', 'wcCode', 'waMember', 'wrMsg', 'wrTaskTitle', 'wrKbTitle', 'wrKbBody', 'wrName', 'wrPath', 'em', 'pw'];

function captureDomState() {
  const values = {};
  for (const id of PRESERVED_INPUT_IDS) {
    const node = el(id);
    if (node && typeof node.value === 'string') values[id] = node.value;
  }
  const leaderChk = el('wrMsgLeader');
  const active = document.activeElement;
  const activeId = active && active.id ? active.id : '';
  const selStart = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
  const selEnd = active && typeof active.selectionEnd === 'number' ? active.selectionEnd : null;
  const prevMain = el('main');
  const prevScrollTop = prevMain ? prevMain.scrollTop : 0;
  const nearBottom = !prevMain || (prevMain.scrollHeight - prevMain.scrollTop - prevMain.clientHeight < 120);
  return {
    values,
    wrMsgLeader: leaderChk ? Boolean(leaderChk.checked) : null,
    activeId,
    selStart,
    selEnd,
    prevScrollTop,
    nearBottom,
  };
}

function restoreDomState(snap) {
  for (const [id, val] of Object.entries(snap.values)) {
    const node = el(id);
    if (node && typeof node.value === 'string') node.value = val;
  }
  if (snap.wrMsgLeader !== null) {
    const chk = el('wrMsgLeader');
    if (chk) chk.checked = snap.wrMsgLeader;
  }
  const main = el('main');
  if (main) {
    if (S.mode === 'chats' && S.room && snap.nearBottom) main.scrollTop = main.scrollHeight;
    else main.scrollTop = snap.prevScrollTop;
  }
  if (snap.activeId) {
    const target = el(snap.activeId);
    if (target && typeof target.focus === 'function') {
      try {
        target.focus();
        if (snap.selStart !== null && typeof target.setSelectionRange === 'function') {
          target.setSelectionRange(snap.selStart, snap.selEnd ?? snap.selStart);
        }
      } catch {}
    }
  }
}

function render() {
  if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
  const root = el('app');
  const snap = captureDomState();
  if (!S.user) {
    const qrCard = S.pendingQr
      ? '<div class="card" style="border-color:var(--accent)"><b>Подключение компьютера по QR-коду</b>'
        + '<p class="muted" style="margin:6px 0">Код: <b>' + esc(S.pendingQr.code) + '</b>. Войдите в аккаунт ниже или откройте ссылку в мобильном приложении.</p>'
        + '<a class="btn primary" style="display:inline-block;text-decoration:none" href="' + esc(qrAppDeepLink()) + '">Открыть в приложении OSnova-deck</a></div>'
      : '';
    root.innerHTML = '<div class="main" style="justify-content:center;max-width:400px;margin:0 auto;width:100%">'
      + qrCard
      + '<div class="card"><h2>OSnova-deck</h2><p class="muted">Войдите, чтобы управлять агентами на Mac и Windows</p>'
      + (S.err ? '<p style="color:var(--err)">' + esc(S.err) + '</p>' : '')
      + '<div style="display:flex;flex-direction:column;gap:8px"><input id="em" type="email" placeholder="Email" /><input id="pw" type="password" placeholder="Пароль" /><button class="btn primary" data-action="login">Войти</button></div></div></div>';
    restoreDomState(snap);
    return;
  }
  if (S.mode === 'rooms') {
    root.innerHTML = '<div class="top">'
      + '<button class="btn" data-action="mode-chats">Чаты</button>'
      + '<button class="btn primary" data-action="mode-rooms">Комнаты</button>'
      + '<div class="grow"></div>'
      + '<button class="btn" data-action="logout">Выйти</button></div>'
      + '<div class="main" id="main">' + renderRoomsView() + '</div>';
    restoreDomState(snap);
    return;
  }
  const host = S.hosts.find(x => x.id === S.hostId);
  const agents = (host?.agents || []).filter(a => a.capabilities?.chat);
  const hostOpts = S.hosts.map(h => '<option value="' + esc(h.id) + '"' + (h.id === S.hostId ? ' selected' : '') + '>' + esc((h.online ? '🟢 ' : '⚫ ') + h.name + (h.accessRole === 'collaborator' ? ' (общий)' : '')) + '</option>').join('');
  const agentOpts = agents.map(a => '<option value="' + esc(a.id) + '"' + (a.id === S.agentId ? ' selected' : '') + '>' + esc(a.name) + '</option>').join('');
  let body = '';
  if (S.pendingQr && S.pendingQr.kind === 'pair') {
    body += '<div class="card" style="border-color:var(--accent)"><b>Привязка нового компьютера по QR-коду</b>'
      + '<p class="muted" style="margin:6px 0">Код сессии: <b>' + esc(S.pendingQr.code) + '</b>. Подтвердите привязку этого ПК к вашему аккаунту.</p>'
      + '<label class="row" style="margin-bottom:8px;cursor:pointer"><input type="checkbox" data-change="qr-pair-multi" ' + (S.pairMultiUser ? 'checked' : '') + ' /> <span>Сразу включить многопользовательский режим</span></label>'
      + '<div class="row"><button class="btn primary" data-action="approve-qr-pair">Подключить компьютер</button>'
      + '<a class="btn" style="text-decoration:none" href="' + esc(qrAppDeepLink()) + '">Открыть в приложении</a>'
      + '<button class="btn" data-action="dismiss-qr-pair">Отмена</button></div></div>';
  }
  if (S.qrNotice) {
    body += '<div class="card" style="border-color:#1E4D45;color:#5EEAD4">' + esc(S.qrNotice) + ' <button class="btn inline-x" data-action="dismiss-qr-notice">×</button></div>';
  }
  if (S.showCodeConnect) {
    body += '<div class="card" style="border-color:var(--accent);display:flex;flex-direction:column;gap:8px">'
      + '<div class="row"><b>Подключение к компьютеру по коду</b><span class="grow"></span><button class="btn inline-x" data-action="web-connect-toggle">×</button></div>'
      + '<input id="wcCode" type="text" placeholder="Код (7K4M-9Q2P) или ссылка из QR" value="' + esc(S.connectInput) + '" />'
      + '<label class="row" style="cursor:pointer"><input type="checkbox" data-change="wc-multi" ' + (S.connectMultiUser ? 'checked' : '') + ' /> <span class="muted">При привязке нового ПК сразу включить многопользовательский режим</span></label>'
      + '<div class="row"><button class="btn primary" data-action="web-connect-submit">Подключиться</button><button class="btn" data-action="web-connect-toggle">Отмена</button></div></div>';
  }
  if (S.showHostAccess && host && host.accessRole !== 'collaborator') {
    const acc = S.hostAccess;
    const cc = S.hostConnectCode;
    const members = acc?.members || [];
    body += '<div class="card" style="border-color:var(--accent);display:flex;flex-direction:column;gap:8px">'
      + '<div class="row"><b>Доступ и код подключения · ' + esc(host.name) + '</b><span class="grow"></span><button class="btn" data-action="web-access-rotate">Новый код</button><button class="btn inline-x" data-action="web-access-toggle">×</button></div>'
      + '<label class="row" style="cursor:pointer"><input type="checkbox" data-change="wa-multi" ' + (acc?.multiUser ? 'checked' : '') + ' /> <span>Многопользовательский режим</span></label>'
      + (cc ? '<div class="row"><span class="pill">Код: <b>' + esc(cc.code) + '</b></span><span class="muted" style="word-break:break-all">' + esc(cc.connectUrl) + '</span></div>' : '')
      + '<div class="row"><input id="waMember" type="text" style="flex:1;min-width:160px" placeholder="Email или ID пользователя" value="' + esc(S.hostMemberInput) + '" /><button class="btn primary" data-action="web-access-add">Добавить</button></div>'
      + (members.length
        ? members.map(m => '<div class="row"><span class="grow"><b>' + esc(m.displayName || m.email || m.userId) + '</b> <span class="muted">' + esc(m.email || '') + '</span></span><button class="btn danger" data-action="web-access-kick" data-user="' + esc(m.userId) + '">Отключить</button></div>').join('')
        : '<div class="muted">Пока подключён только владелец.</div>')
      + '</div>';
  }
  if (S.quota && S.quota.exhausted) {
    const resetText = S.quota.resetsAt
      ? new Date(S.quota.resetsAt).toLocaleString('ru-RU', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })
      : '';
    const winText = (S.quota.windows || []).map(w => esc(w.label + ': ' + w.usedPercent + '%')).join(' · ');
    body += '<div class="card" style="border-color:#5E272A;color:var(--err)"><b>Лимит использования исчерпан</b>'
      + (resetText ? '<div>Обновится: ' + esc(resetText) + '</div>' : (S.quota.summary ? '<div>' + esc(S.quota.summary) + '</div>' : ''))
      + (winText ? '<div class="muted">' + winText + '</div>' : '')
      + '</div>';
  }
  if (S.err) body += '<div class="card" style="border-color:#5E272A;color:var(--err)">' + esc(S.err) + '</div>';
  S.approvals.forEach((req, i) => {
    const opts = (req.params?.options || []).map(o =>
      '<button class="btn" data-action="answer-perm" data-idx="' + i + '" data-opt="' + esc(o.optionId) + '">' + esc(o.name || o.optionId) + '</button>'
    ).join(' ');
    body += '<div class="card"><b>Запрос разрешения:</b> ' + esc(req.params?.toolCall?.title || '')
      + '<div class="row" style="margin-top:8px">' + opts
      + '<button class="btn ok" data-action="allow-all-perm" data-idx="' + i + '">Разрешать полностью</button>'
      + '<button class="btn danger" data-action="answer-perm" data-idx="' + i + '">Отклонить</button></div></div>';
  });
  if (!S.room) {
    body += '<div class="row"><button class="btn primary" data-action="create-chat">+ Новый чат</button><button class="btn" data-action="refresh-ws">Обновить</button>'
      + (host?.agents?.some(a => a.id === S.agentId && a.capabilities?.webUi) ? '<a class="btn" href="/ui/' + esc(S.hostId) + '/" target="_blank">Web UI</a>' : '') + '</div>';
    if (!S.chats.length) body += '<div class="muted">Нет чатов или агент ещё подключается…</div>';
    S.chats.forEach(c => {
      body += '<div class="card chat-item" data-action="open-chat" data-id="' + esc(c.id) + '"><div class="grow"><b>' + esc(c.title) + '</b><div class="muted">' + esc(c.project || c.cwd) + '</div></div><span class="pill">' + esc(c.model || c.source) + '</span></div>';
    });
  } else {
    if (S.room.readOnly) {
      body += '<div class="card" style="border-color:#5E4B23"><div>' + esc(S.room.notice || 'Только чтение') + '</div><div class="row" style="margin-top:8px">'
        + (S.room.canTakeover ? '<button class="btn primary" data-action="takeover-chat">Продолжить здесь (закрыть на ПК)</button>' : '')
        + (S.room.canFork ? '<button class="btn" data-action="fork-chat">Продолжить в копии</button>' : '')
        + '</div></div>';
    }
    S.items.forEach((it, idx) => {
      if (it.role === 'tool') body += '<div class="tool"><b>' + esc(it.title) + '</b> <span class="muted">' + esc(it.status) + '</span>' + (it.detail ? '<pre>' + esc(it.detail) + '</pre>' : '') + '</div>';
      else {
        const imgsHtml = (it.images && it.images.length)
          ? '<div class="msg-imgs">' + it.images.map(img => '<img class="msg-img" src="data:' + esc(safeImageMime(img.mimeType)) + ';base64,' + esc(img.data) + '" alt="' + esc(img.name || 'Фото') + '" />').join('') + '</div>'
          : '';
        const acts = (it.role === 'assistant' && it.text)
          ? '<div class="msg-actions"><button type="button" class="btn" data-action="quote-msg" data-idx="' + idx + '">В контекст</button><button type="button" class="btn" data-action="branch-msg" data-idx="' + idx + '">Форк</button></div>'
          : '';
        body += '<div class="msg ' + esc(it.role) + '">' + imgsHtml + esc(it.text) + acts + '</div>';
      }
    });
  }
  const modelOpt = S.options.find(o => o.category === 'model' || o.id === 'model');
  const modelChoices = modelOpt ? (modelOpt.options || []).flatMap(g => g.options ? g.options : [g]) : [];
  root.innerHTML = '<div class="top">'
    + (S.room ? '<button class="btn" data-action="back-list">‹</button>' : '')
    + '<button class="btn primary" data-action="mode-chats">Чаты</button>'
    + '<button class="btn" data-action="mode-rooms">Комнаты</button>'
    + '<select data-change="host-select">' + hostOpts + '</select>'
    + '<select data-change="agent-select">' + agentOpts + '</select>'
    + '<button class="btn" data-action="web-connect-toggle" title="Подключиться к ПК по коду или ссылке QR">Код ПК</button>'
    + (host && host.accessRole !== 'collaborator' ? '<button class="btn" data-action="web-access-toggle" title="Многопользовательский доступ и код подключения">Доступ</button>' : '')
    + '<div class="grow"></div>'
    + (S.quota && ((S.quota.windows && S.quota.windows.length) || S.quota.creditsBalance)
      ? '<span class="pill"' + (S.quota.exhausted ? ' style="border-color:#5E272A;color:var(--err)"' : (S.quota.creditsBalance && !(S.quota.windows && S.quota.windows.length) ? ' style="border-color:#1E4D45;color:#5EEAD4"' : '')) + ' title="' + esc(S.quota.summary || '') + '">'
        + esc((S.quota.windows && S.quota.windows.length)
          ? (S.quota.exhausted ? 'Лимит 0%' : (S.quota.windows[0].label + ' ' + S.quota.windows[0].usedPercent + '%'))
          : S.quota.creditsBalance)
        + '</span>'
      : '')
    + (S.room ? '<button class="btn ' + (S.room.autoApprove ? 'ok' : '') + '" data-action="toggle-auto">' + (S.room.autoApprove ? 'Авто ✓' : 'Права') + '</button>' : '')
    + '<button class="btn" data-action="logout">Выйти</button></div>'
    + '<div class="main" id="main">' + body + '</div>'
    + (S.room && !S.room.readOnly
      ? '<div class="composer">'
        + S.notes.map((n, i) => '<div class="note-card"><div class="grow">' + esc(n.slice(0, 180)) + '</div><button type="button" class="btn inline-x" data-action="remove-note" data-idx="' + i + '">×</button></div>').join('')
        + '<div class="row">'
        + (modelOpt ? '<select data-change="model-select" data-config-id="' + esc(modelOpt.id) + '">' + modelChoices.map(m => '<option value="' + esc(m.value) + '"' + (m.value === modelOpt.currentValue ? ' selected' : '') + '>' + esc(m.name) + '</option>').join('') + '</select>' : '')
        + '<label class="btn">+ Файл<input type="file" multiple hidden data-change="attach-files" /></label>'
        + S.attachments.map((a, i) => a.isImage
          ? '<span class="thumb-wrap"><img class="thumb" src="data:' + esc(safeImageMime(a.mime)) + ';base64,' + esc(a.base64) + '" alt="' + esc(a.name) + '" /><button type="button" class="thumb-x" data-action="remove-att" data-idx="' + i + '">×</button></span>'
          : '<span class="pill">' + esc(a.name) + ' <button type="button" class="btn inline-x" data-action="remove-att" data-idx="' + i + '">×</button></span>'
        ).join('')
        + '</div><div class="row"><textarea id="msgBox" placeholder="Сообщение…"></textarea>'
        + (S.prompting ? '<button class="btn danger" data-action="stop-prompt">Стоп</button>' : '<button class="btn primary" data-action="send-prompt">↑</button>')
        + '</div></div>'
      : '');
  restoreDomState(snap);
}

const appRoot = el('app');
appRoot.addEventListener('click', async ev => {
  const target = ev.target.closest('[data-action]');
  if (!target) return;
  const action = target.getAttribute('data-action');
  try {
    switch (action) {
      case 'login': {
        const d = await api('/v1/auth/login', 'POST', { email: el('em').value, password: el('pw').value });
        saveTokens(d.accessToken, d.refreshToken);
        S.err = '';
        await boot();
        break;
      }
      case 'approve-qr-pair': {
        if (!S.pendingQr || S.pendingQr.kind !== 'pair') break;
        const code = S.pendingQr.code;
        const res = await api('/v1/pairing/host-sessions/approve', 'POST', { code, multiUser: S.pairMultiUser });
        S.pendingQr = null;
        clearQrQueryFromUrl();
        const h = await api('/v1/hosts'); S.hosts = h.hosts || [];
        if (res.host?.id) {
          S.hostId = res.host.id;
          const a = (res.host.agents || []).find(x => x.capabilities?.chat);
          S.agentId = a ? a.id : '';
        }
        S.qrNotice = 'Компьютер «' + (res.host?.name || 'ПК') + '» привязан и скоро появится в сети';
        S.err = '';
        connectWs();
        render();
        break;
      }
      case 'dismiss-qr-pair':
        S.pendingQr = null;
        clearQrQueryFromUrl();
        render();
        break;
      case 'dismiss-qr-notice':
        S.qrNotice = '';
        render();
        break;
      case 'web-connect-toggle':
        S.showCodeConnect = !S.showCodeConnect;
        if (S.showCodeConnect) S.showHostAccess = false;
        render();
        break;
      case 'web-connect-submit': {
        const raw = el('wcCode')?.value ?? S.connectInput;
        S.connectInput = raw;
        const parsed = parseWebConnectInput(raw);
        if (!parsed) throw new Error('Введите код (7K4M-9Q2P) или ссылку из QR-кода');
        let res;
        if (parsed.kind === 'pair') {
          res = await api('/v1/pairing/host-sessions/approve', 'POST', { code: parsed.code, multiUser: S.connectMultiUser });
          S.qrNotice = 'Компьютер «' + (res.host?.name || 'ПК') + '» привязан';
        } else {
          try {
            res = await api('/v1/hosts/connect', 'POST', { code: parsed.code, ...(parsed.host ? { hostId: parsed.host } : {}) });
            S.qrNotice = 'Подключено к компьютеру «' + (res.host?.name || 'ПК') + '»';
          } catch (connectErr) {
            if (!parsed.host && /не найден|истёк|404|invalid-code/i.test(String(connectErr?.message || ''))) {
              res = await api('/v1/pairing/host-sessions/approve', 'POST', { code: parsed.code, multiUser: S.connectMultiUser });
              S.qrNotice = 'Компьютер «' + (res.host?.name || 'ПК') + '» привязан';
            } else {
              throw connectErr;
            }
          }
        }
        S.showCodeConnect = false;
        S.connectInput = '';
        const h = await api('/v1/hosts'); S.hosts = h.hosts || [];
        if (res.host?.id) {
          S.hostId = res.host.id;
          const a = (res.host.agents || []).find(x => x.capabilities?.chat);
          S.agentId = a ? a.id : '';
        }
        S.err = '';
        connectWs();
        render();
        break;
      }
      case 'web-access-toggle':
        S.showHostAccess = !S.showHostAccess;
        if (S.showHostAccess) {
          S.showCodeConnect = false;
          await loadWebHostAccess(true);
        }
        render();
        break;
      case 'web-access-rotate':
        if (S.hostId) {
          S.hostConnectCode = await api('/v1/hosts/' + encodeURIComponent(S.hostId) + '/connect-code', 'POST', {});
          render();
        }
        break;
      case 'web-access-add': {
        const userId = (el('waMember')?.value || S.hostMemberInput || '').trim();
        if (!S.hostId || !userId) throw new Error('Введите email или ID пользователя');
        const res = await api('/v1/hosts/' + encodeURIComponent(S.hostId) + '/access/members', 'POST', { userId });
        S.hostAccess = res.access || S.hostAccess;
        S.hostMemberInput = '';
        const h = await api('/v1/hosts'); S.hosts = h.hosts || [];
        render();
        break;
      }
      case 'web-access-kick': {
        const uid = target.getAttribute('data-user');
        if (S.hostId && uid) {
          const res = await api('/v1/hosts/' + encodeURIComponent(S.hostId) + '/access/members/' + encodeURIComponent(uid), 'DELETE');
          if (res.access) S.hostAccess = res.access;
          const h = await api('/v1/hosts'); S.hosts = h.hosts || [];
          render();
        }
        break;
      }
      case 'back-list':
        if (S.room?.sessionId && !S.prompting) rpc('session/close', { sessionId: S.room.sessionId }).catch(() => {});
        S.room = null; render();
        break;
      case 'toggle-auto':
        await toggleAuto();
        break;
      case 'logout':
        await api('/v1/auth/logout', 'POST').catch(() => {});
        saveTokens('', '');
        location.reload();
        break;
      case 'create-chat':
        await createChat();
        break;
      case 'refresh-ws':
        connectWs();
        break;
      case 'open-chat': {
        const id = target.getAttribute('data-id');
        if (id) await openChat(id);
        break;
      }
      case 'takeover-chat':
        await takeoverChat();
        break;
      case 'fork-chat':
        await forkChat();
        break;
      case 'quote-msg': {
        const idx = Number(target.getAttribute('data-idx'));
        const sel = String(window.getSelection?.()?.toString() || '').trim();
        const txt = sel || (S.items[idx]?.text || '').slice(0, 600);
        if (txt && !S.notes.includes(txt)) { S.notes.push(txt); render(); }
        break;
      }
      case 'branch-msg': {
        const idx = Number(target.getAttribute('data-idx'));
        const sel = String(window.getSelection?.()?.toString() || '').trim();
        const item = S.items[idx];
        if (item) await branchChat(sel || item.text.slice(0, 600), item.text, item.role);
        break;
      }
      case 'remove-note': {
        const idx = Number(target.getAttribute('data-idx'));
        if (!Number.isNaN(idx)) { S.notes.splice(idx, 1); render(); }
        break;
      }
      case 'answer-perm': {
        const idx = Number(target.getAttribute('data-idx'));
        const opt = target.getAttribute('data-opt') || null;
        if (!Number.isNaN(idx)) answerPerm(idx, opt);
        break;
      }
      case 'allow-all-perm': {
        const idx = Number(target.getAttribute('data-idx'));
        if (!Number.isNaN(idx)) {
          await rpc('x/session/auto_approve', { sessionId: S.room?.sessionId, enabled: true, all: true });
          if (S.room) S.room.autoApprove = true;
          const a = (S.approvals[idx]?.params?.options || [])[0];
          answerPerm(idx, a?.optionId || null);
        }
        break;
      }
      case 'remove-att': {
        const idx = Number(target.getAttribute('data-idx'));
        if (!Number.isNaN(idx)) { S.attachments.splice(idx, 1); render(); }
        break;
      }
      case 'stop-prompt':
        if (S.room) await rpc('session/cancel', { sessionId: S.room.sessionId });
        break;
      case 'send-prompt':
        await sendPrompt();
        break;
      case 'mode-chats':
        disconnectRoomWs();
        S.mode = 'chats';
        render();
        break;
      case 'mode-rooms':
        S.mode = 'rooms';
        await loadRoomsList();
        break;
      case 'web-rooms-refresh':
        await loadRoomsList();
        break;
      case 'web-room-create-toggle':
        S.showCreateRoom = !S.showCreateRoom;
        render();
        break;
      case 'web-room-create-save': {
        const name = (el('wrName')?.value || '').trim();
        const projectPath = (el('wrPath')?.value || '').trim();
        const hostId = el('wrHost')?.value || '';
        const res = await api('/v1/rooms', 'POST', { name, projectPath, ...(hostId ? { hostIds: [hostId] } : {}) });
        S.showCreateRoom = false;
        await loadRoomsList();
        if (res.room?.id) await loadRoomDetail(res.room.id);
        break;
      }
      case 'web-room-open': {
        const id = target.getAttribute('data-id');
        if (id) { S.kbDoc = null; await loadRoomDetail(id); }
        break;
      }
      case 'web-room-back':
        disconnectRoomWs();
        S.activeRoom = null;
        S.kbDoc = null;
        await loadRoomsList();
        break;
      case 'web-room-refresh':
        if (S.activeRoom) await loadRoomDetail(S.activeRoom.id, false);
        break;
      case 'web-room-tab':
        S.roomTab = target.getAttribute('data-tab') || 'chat';
        render();
        break;
      case 'web-room-join': {
        const id = target.getAttribute('data-id');
        if (id) { await api('/v1/rooms/' + encodeURIComponent(id) + '/join', 'POST', {}); await loadRoomsList(); await loadRoomDetail(id); }
        break;
      }
      case 'web-room-decline': {
        const id = target.getAttribute('data-id');
        if (id) { await api('/v1/rooms/' + encodeURIComponent(id) + '/invitations/decline', 'POST', {}); await loadRoomsList(); }
        break;
      }
      case 'web-room-msg-send': {
        const text = (el('wrMsg')?.value || '').trim();
        if (S.activeRoom && text) {
          const triggerLeader = Boolean(el('wrMsgLeader')?.checked);
          await api('/v1/rooms/' + encodeURIComponent(S.activeRoom.id) + '/messages', 'POST', { text, triggerLeader });
          await loadRoomDetail(S.activeRoom.id, false);
        }
        break;
      }
      case 'web-room-task-add': {
        const title = (el('wrTaskTitle')?.value || '').trim();
        if (S.activeRoom && title) {
          await api('/v1/rooms/' + encodeURIComponent(S.activeRoom.id) + '/tasks', 'POST', { title, dispatch: false });
          await loadRoomDetail(S.activeRoom.id, false);
        }
        break;
      }
      case 'web-task-claim':
      case 'web-task-finish':
      case 'web-task-cancel':
      case 'web-task-dispatch':
      case 'web-task-retry': {
        const id = target.getAttribute('data-id');
        if (S.activeRoom && id) {
          const act = action.slice('web-task-'.length);
          const payload = act === 'finish' ? { outcome: 'done' } : {};
          await api('/v1/rooms/' + encodeURIComponent(S.activeRoom.id) + '/tasks/' + encodeURIComponent(id) + '/' + act, 'POST', payload);
          await loadRoomDetail(S.activeRoom.id, false);
        }
        break;
      }
      case 'web-kb-open': {
        const file = target.getAttribute('data-file');
        if (S.activeRoom && file) {
          const d = await api('/v1/rooms/' + encodeURIComponent(S.activeRoom.id) + '/knowledge/' + encodeURIComponent(file));
          S.kbDoc = d.document || null;
          render();
        }
        break;
      }
      case 'web-kb-close':
        S.kbDoc = null;
        render();
        break;
      case 'web-kb-save': {
        const title = (el('wrKbTitle')?.value || '').trim();
        const content = el('wrKbBody')?.value || '';
        if (S.activeRoom && (title || content.trim())) {
          await api('/v1/rooms/' + encodeURIComponent(S.activeRoom.id) + '/knowledge', 'POST', { title, content });
          await loadRoomDetail(S.activeRoom.id, false);
        }
        break;
      }
      case 'web-kb-del': {
        const file = target.getAttribute('data-file');
        if (S.activeRoom && file) {
          await api('/v1/rooms/' + encodeURIComponent(S.activeRoom.id) + '/knowledge/' + encodeURIComponent(file), 'DELETE');
          if (S.kbDoc?.filename === file) S.kbDoc = null;
          await loadRoomDetail(S.activeRoom.id, false);
        }
        break;
      }
    }
  } catch (e) {
    S.err = e.message;
    render();
  }
});

appRoot.addEventListener('change', async ev => {
  const target = ev.target.closest('[data-change]');
  if (!target) return;
  const kind = target.getAttribute('data-change');
  try {
    switch (kind) {
      case 'host-select': {
        S.hostId = target.value;
        S.room = null;
        S.quota = null;
        const h = S.hosts.find(x => x.id === S.hostId);
        S.agentId = h?.agents?.find(a => a.capabilities?.chat)?.id || '';
        connectWs();
        break;
      }
      case 'agent-select':
        S.agentId = target.value;
        S.room = null;
        S.quota = null;
        connectWs();
        break;
      case 'model-select': {
        const configId = target.getAttribute('data-config-id');
        if (S.room && configId) {
          const r = await rpc('session/set_config_option', { sessionId: S.room.sessionId, configId, value: target.value });
          S.options = r.configOptions || S.options;
          render();
        }
        break;
      }
      case 'attach-files':
        if (target.files) attachFiles(target.files);
        break;
      case 'qr-pair-multi':
        S.pairMultiUser = Boolean(target.checked);
        break;
      case 'wc-multi':
        S.connectMultiUser = Boolean(target.checked);
        break;
      case 'wa-multi':
        if (S.hostId) {
          const res = await api('/v1/hosts/' + encodeURIComponent(S.hostId) + '/access', 'PATCH', { multiUser: Boolean(target.checked) });
          S.hostAccess = res.access || S.hostAccess;
          const h = await api('/v1/hosts'); S.hosts = h.hosts || [];
          render();
        }
        break;
    }
  } catch (e) {
    S.err = e.message;
    render();
  }
});

boot();
`;
