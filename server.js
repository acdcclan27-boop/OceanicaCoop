'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 8080);
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 100);
const rooms = new Map();
const peers = new Map();
const OPEN = WebSocket.OPEN;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function send(ws, payload) {
  if (ws.readyState === OPEN) ws.send(JSON.stringify(payload));
}

function fail(ws, message) {
  send(ws, { type: 'error', message });
}

function cleanText(value, maxLength, fallback = '') {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength) || fallback;
}

function makeCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) {
      code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    }
  } while (rooms.has(code));
  return code;
}

function playerList(room) {
  return [...room.members].map((ws) => {
    const p = peers.get(ws);
    return {
      id: p.id,
      name: p.name,
      color: p.color,
      p: p.state.p || [0, 3, 0],
      yaw: p.state.yaw || 0,
      hand: p.state.hand ?? null,
      walk: !!p.state.walk,
      wear: Array.isArray(p.state.wear) ? p.state.wear : [],
      drive: p.state.drive || null
    };
  });
}

function broadcastPlayers(room) {
  const message = { type: 'players', players: playerList(room) };
  for (const ws of room.members) send(ws, message);
}

function broadcastRooms(ws) {
  const list = [...rooms.values()].map((room) => ({
    code: room.code,
    name: room.name,
    players: room.members.size,
    maxPlayers: room.maxPlayers,
    locked: !!room.password
  }));
  send(ws, { type: 'rooms', rooms: list });
}

function createWorld() {
  return {
    seed: crypto.randomInt(1, 2_147_483_647),
    color: 0,
    b: [],
    cut: {},
    d: [],
    time: 600,
    hp: 0,
    fuel: 0,
    bf: 0,
    tr: null,
    bt: null,
    wellT: 0
  };
}

function copyJsonWithinLimit(value, maxBytes) {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function copyWorldArray(value, maxItems, maxBytes) {
  if (!Array.isArray(value)) return [];
  const result = [];
  let usedBytes = 2;
  for (const item of value.slice(0, maxItems)) {
    const copy = copyJsonWithinLimit(item, 8192);
    if (copy === null) continue;
    const size = Buffer.byteLength(JSON.stringify(copy), 'utf8') + 1;
    if (usedBytes + size > maxBytes) break;
    result.push(copy);
    usedBytes += size;
  }
  return result;
}

function copyWorldRecord(value, maxEntries, maxBytes) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  let usedBytes = 2;
  for (const [key, item] of Object.entries(value).slice(0, maxEntries)) {
    if (!key || key.length > 120 || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (!Number.isFinite(item)) continue;
    const size = Buffer.byteLength(JSON.stringify(key) + ':' + JSON.stringify(item), 'utf8') + 1;
    if (usedBytes + size > maxBytes) break;
    result[key] = item;
    usedBytes += size;
  }
  return result;
}

function importWorldSnapshot(source) {
  const world = createWorld();
  if (!source || typeof source !== 'object' || Array.isArray(source)) return world;
  if (Number.isSafeInteger(source.seed) && source.seed > 0 && source.seed <= 2_147_483_647) world.seed = source.seed;
  if (Number.isInteger(source.color)) world.color = Math.max(0, Math.min(7, source.color));
  world.b = copyWorldArray(source.b, 5000, 300 * 1024).filter((item) => Array.isArray(item));
  world.cut = copyWorldRecord(source.cut, 10_000, 80 * 1024);
  world.d = copyWorldArray(source.d, 2500, 80 * 1024).filter((item) => Array.isArray(item));
  if (Number.isFinite(source.time)) world.time = Math.max(0, Math.min(1440, source.time));
  for (const key of ['hp', 'fuel', 'bf', 'wellT']) {
    if (Number.isFinite(source[key])) world[key] = Math.max(0, Math.min(1_000_000, source[key]));
  }
  for (const key of ['tr', 'bt']) {
    if (source[key] == null) world[key] = null;
    else world[key] = copyJsonWithinLimit(source[key], 16 * 1024);
  }
  return world;
}

function sameArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((value, i) => {
      if (typeof value === 'number' && typeof b[i] === 'number') {
        return Math.abs(value - b[i]) < 0.01;
      }
      return value === b[i];
    });
}

function applyWorldEvent(world, ev) {
  if (!ev || typeof ev.kind !== 'string') return;
  if (ev.kind === 'build' && Array.isArray(ev.q)) {
    if (!world.b.some((item) => sameArray(item, ev.q))) world.b.push(ev.q);
  } else if (ev.kind === 'demolish' && Array.isArray(ev.q)) {
    const i = world.b.findIndex((item) => sameArray(item, ev.q));
    if (i >= 0) world.b.splice(i, 1);
  } else if (ev.kind === 'door' && Array.isArray(ev.q)) {
    const item = world.b.find((entry) => sameArray(entry, ev.q));
    if (item) item[5] = !!ev.open;
  } else if (ev.kind === 'cut' && ev.i != null) {
    world.cut[String(ev.i)] = ev.until;
  } else if (ev.kind === 'dropAdd' && ev.drop) {
    world.d.push(ev.drop);
  } else if (ev.kind === 'dropTake' && ev.drop) {
    const key = JSON.stringify(ev.drop);
    const i = world.d.findIndex((drop) => JSON.stringify(drop) === key);
    if (i >= 0) world.d.splice(i, 1);
  } else if (ev.kind === 'vehicle') {
    world.tr = ev.tr ?? world.tr;
    world.bt = ev.bt ?? world.bt;
    world.hp = ev.hp ?? world.hp;
    world.fuel = ev.fuel ?? world.fuel;
    world.bf = ev.bf ?? world.bf;
  } else if (ev.kind === 'time' && Number.isFinite(ev.time)) {
    world.time = ev.time;
  } else if (ev.kind === 'well') {
    world.wellT = ev.until ?? world.wellT;
  }
}

function leaveRoom(ws, { notify = true } = {}) {
  const peer = peers.get(ws);
  if (!peer?.roomCode) return;
  const room = rooms.get(peer.roomCode);
  peer.roomCode = null;
  if (!room) return;

  const wasHost = room.host === ws;
  room.members.delete(ws);
  if (notify) send(ws, { type: 'left' });

  if (wasHost) {
    for (const member of room.members) {
      send(member, {
        type: 'kicked',
        message: 'Хост отключился — комната закрыта.'
      });
      const memberPeer = peers.get(member);
      if (memberPeer) memberPeer.roomCode = null;
      member.close(1000, 'Host left');
    }
    rooms.delete(room.code);
    return;
  }

  broadcastPlayers(room);
  if (room.members.size === 0) rooms.delete(room.code);
}

function enterRoom(ws, room) {
  const peer = peers.get(ws);
  if (!peer) return;
  if (peer.roomCode) leaveRoom(ws, { notify: false });

  if (room.members.size >= room.maxPlayers) return fail(ws, 'В комнате нет свободных мест.');
  if ([...room.members].some((member) => peers.get(member)?.id === peer.id)) {
    return fail(ws, 'Игрок с таким ID уже находится в комнате.');
  }

  room.members.add(ws);
  peer.roomCode = room.code;
  peer.state = { p: [0, 3, 0], yaw: 0, hand: null, walk: false, wear: [], drive: null };

  send(ws, {
    type: 'joined',
    code: room.code,
    isHost: room.host === ws,
    you: { id: peer.id, name: peer.name, color: peer.color },
    serverTime: Date.now(),
    world: room.world,
    players: playerList(room)
  });
  broadcastPlayers(room);
}

function handleMessage(ws, message) {
  const peer = peers.get(ws);
  if (!peer) return;

  if (message.type === 'auth') {
    const id = cleanText(message.playerId, 80);
    if (!id) return fail(ws, 'Не удалось определить ID игрока.');
    peer.id = id;
    peer.name = cleanText(message.name, 24, 'Игрок');
    peer.color = Number.isInteger(message.color) ? Math.max(0, Math.min(7, message.color)) : 0;
    peer.authed = true;
    return send(ws, {
      type: 'auth_ok',
      playerId: peer.id,
      name: peer.name,
      color: peer.color
    });
  }

  if (!peer.authed) return fail(ws, 'Сначала подключитесь к серверу.');

  if (message.type === 'list') return broadcastRooms(ws);

  if (message.type === 'create') {
    if (peer.roomCode) leaveRoom(ws, { notify: false });
    if (rooms.size >= MAX_ROOMS) return fail(ws, 'Сервер заполнен — попробуйте позже.');
    const room = {
      code: makeCode(),
      name: cleanText(message.name, 40, `Остров ${peer.name}`),
      password: cleanText(message.password, 64),
      maxPlayers: Math.max(2, Math.min(16, Number.parseInt(message.maxPlayers, 10) || 4)),
      host: ws,
      members: new Set(),
      world: importWorldSnapshot(message.world)
    };
    rooms.set(room.code, room);
    enterRoom(ws, room);
    return;
  }

  if (message.type === 'join') {
    const code = cleanText(message.code, 12).toUpperCase();
    const room = rooms.get(code);
    if (!room) return fail(ws, 'Комната не найдена. Проверьте код.');
    if (room.password && room.password !== String(message.password || '')) {
      return fail(ws, 'Неверный пароль комнаты.');
    }
    return enterRoom(ws, room);
  }

  if (message.type === 'leave') return leaveRoom(ws);

  if (!peer.roomCode) {
    if (message.type === 'ping') return send(ws, { type: 'pong' });
    return fail(ws, 'Сначала войдите в комнату.');
  }

  const room = rooms.get(peer.roomCode);
  if (!room) {
    peer.roomCode = null;
    return fail(ws, 'Комната уже закрыта.');
  }

  if (message.type === 'state') {
    if (Array.isArray(message.p) && message.p.length >= 3 &&
        message.p.slice(0, 3).every(Number.isFinite)) {
      peer.state = {
        p: message.p.slice(0, 3),
        yaw: Number.isFinite(message.yaw) ? message.yaw : 0,
        hand: cleanText(message.hand, 24),
        walk: !!message.walk,
        wear: Array.isArray(message.wear) ? message.wear.slice(0, 8).map((x) => cleanText(x, 24)) : [],
        drive: ['truck', 'boat'].includes(message.drive) ? message.drive : null
      };
      broadcastPlayers(room);
    }
    return;
  }

  if (message.type === 'event') {
    if (!message.ev || typeof message.ev !== 'object') return;
    applyWorldEvent(room.world, message.ev);
    const packet = { type: 'event', ev: message.ev };
    for (const member of room.members) {
      if (member !== ws) send(member, packet);
    }
    return;
  }

  if (message.type === 'chat') {
    const text = cleanText(message.text, 240);
    if (!text) return;
    const packet = { type: 'chat', id: peer.id, from: peer.name, text };
    for (const member of room.members) send(member, packet);
    return;
  }

  if (message.type === 'ping') return send(ws, { type: 'pong' });
  fail(ws, 'Неизвестная команда.');
}

const ADMIN_KEY = String(process.env.ADMIN_KEY || '');

function isAdmin(req) {
  const got = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
  const want = Buffer.from(ADMIN_KEY);
  return ADMIN_KEY.length >= 8 && got.length === want.length && crypto.timingSafeEqual(got, want);
}

function adminCommand(cmd) {
  if (cmd.action === 'rooms') {
    return { rooms: [...rooms.values()].map((room) => ({
      code: room.code, name: room.name, locked: !!room.password,
      hour: Math.floor(room.world.time / 60), builds: room.world.b.length,
      players: [...room.members].map((ws) => ({ id: peers.get(ws).id, name: peers.get(ws).name }))
    })) };
  }
  const room = rooms.get(String(cmd.code || '').toUpperCase());
  if (cmd.action === 'say') {
    const text = cleanText(cmd.text, 240);
    const targets = cmd.code ? [room].filter(Boolean) : [...rooms.values()];
    for (const r of targets) for (const ws of r.members) send(ws, { type: 'chat', id: 'server', from: 'Сервер', text });
    return { ok: true, rooms: targets.length };
  }
  if (!room) return { error: 'Комната не найдена' };
  if (cmd.action === 'kick') {
    const ws = [...room.members].find((w) => peers.get(w).id === cmd.id);
    if (!ws) return { error: 'Игрок не найден' };
    send(ws, { type: 'kicked', message: 'Вас удалил администратор.' });
    leaveRoom(ws, { notify: false });
    ws.close();
    return { ok: true };
  }
  if (cmd.action === 'close') {
    for (const ws of [...room.members]) {
      send(ws, { type: 'kicked', message: 'Комната закрыта администратором.' });
      peers.get(ws).roomCode = null;
      ws.close();
    }
    rooms.delete(room.code);
    return { ok: true };
  }
  if (cmd.action === 'time') {
    const time = Number(cmd.hour) * 60;
    if (!(time >= 0 && time < 1440)) return { error: 'Час от 0 до 23' };
    room.world.time = time;
    for (const ws of room.members) send(ws, { type: 'event', ev: { kind: 'time', time } });
    return { ok: true };
  }
  return { error: 'Неизвестная команда' };
}

const ADMIN_PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Oceanica: управление</title><style>body{font:16px sans-serif;max-width:600px;margin:auto;padding:12px}input,button{font:inherit;padding:8px;margin:3px}</style>
<h2>Управление сервером</h2><input id=k type=password placeholder="ADMIN_KEY"><button onclick="load()">Показать комнаты</button><br>
<input id=t placeholder="Сообщение всем"><button onclick="run({action:'say',text:t.value})">Отправить</button><div id=out></div>
<script>
async function api(c){const r=await fetch('/admin/api',{method:'POST',headers:{authorization:'Bearer '+k.value},body:JSON.stringify(c)});return r.json()}
async function run(c){const a=await api(c);if(a.error)alert(a.error);load()}
function add(p,tag,text,fn){const e=document.createElement(tag);e.textContent=text;if(fn)e.onclick=fn;p.append(e);return e}
async function load(){const a=await api({action:'rooms'});out.textContent=a.error||(a.rooms.length?'':'Комнат нет');for(const r of a.rooms||[]){
add(out,'h3',r.name+' ['+r.code+'] '+r.hour+' ч, построек: '+r.builds);
add(out,'button','Утро',()=>run({action:'time',code:r.code,hour:8}));add(out,'button','Ночь',()=>run({action:'time',code:r.code,hour:23}));
add(out,'button','Закрыть комнату',()=>confirm('Закрыть?')&&run({action:'close',code:r.code}));
for(const p of r.players){const d=add(out,'div',p.name);add(d,'button','Выгнать',()=>run({action:'kick',code:r.code,id:p.id}))}}}
</script>`;

const server = http.createServer((req, res) => {
  const reply = (status, type, body) => {
    res.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  };
  const json = (status, data) => reply(status, 'application/json', JSON.stringify(data));
  if (req.url === '/status') {
    return json(200, { rooms: rooms.size, players: [...rooms.values()].reduce((n, r) => n + r.members.size, 0), uptimeMinutes: Math.floor(process.uptime() / 60) });
  }
  if (req.url === '/admin') return reply(200, 'text/html', ADMIN_PAGE);
  if (req.url === '/admin/api' && req.method === 'POST') {
    if (!isAdmin(req)) return json(401, { error: 'Неверный ключ администратора' });
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      try { json(200, adminCommand(JSON.parse(body))); } catch { json(400, { error: 'Некорректный запрос' }); }
    });
    return;
  }
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Oceanica co-op server is running.');
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const wss = new WebSocket.Server({
  server,
  path: '/ws',
  maxPayload: 512 * 1024,
  perMessageDeflate: false
});

wss.on('connection', (ws) => {
  peers.set(ws, { id: '', name: 'Игрок', color: 0, authed: false, roomCode: null, state: {} });
  ws.on('message', (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(ws, 'Некорректное сообщение.');
      handleMessage(ws, message);
    } catch {
      fail(ws, 'Некорректный формат сообщения.');
    }
  });
  ws.on('close', () => {
    leaveRoom(ws, { notify: false });
    peers.delete(ws);
  });
  ws.on('error', (error) => console.error('WebSocket error:', error.message));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Oceanica co-op server listening on port ${PORT}`);
});
