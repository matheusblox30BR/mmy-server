'use strict';
// mmy-server — servidor multiplayer do Mecha Maker (WebSocket em /ws)
// Também serve o jogo: se existir um index.html ao lado deste arquivo, ele abre na raiz "/".
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const NAME = 'mmy-server';
const MAX_PER_ROOM = 8;
const TICK_MS = Math.round(1000 / 15);   // 15 envios de estado por segundo
const MAX_MSG_PER_SEC = 90;
const MAX_DESIGN = 20000;                // tamanho máximo do desenho do mecha (JSON)
const EV_KINDS = new Set(['bullet', 'rocket', 'boom', 'fx', 'grab', 'earn', 'cpus', 'cdmg', 'cdie', 'brk', 'wave']);
const LEAD_KINDS = new Set(['cpus', 'cdie', 'wave']);   // só o líder da equipe manda (ele simula os CPUs)
const TEAM_MAX = 2;                      // equipe = você + 1 amigo (salas "eq-CODIGO")
const metas = new Map();                 // sala de equipe -> { lead, cfg, started }
const STATE_KEYS = ['x', 'y', 'z', 'h', 'qx', 'qy', 'qz', 'qw', 'vx', 'vy', 'vz', 'hp', 'j', 'sh'];

const rooms = new Map();                 // nome -> Set de clientes
let nextId = 1;

const clean = (s, max, fallback) => {
  s = String(s == null ? '' : s).replace(/[^\w\- áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/g, '').trim().slice(0, max);
  return s || fallback;
};
const send = (c, obj) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(obj)); };
const others = (room, me) => [...room].filter(x => x !== me);
const publicInfo = c => ({ id: c.id, name: c.name, design: c.design, s: c.s });

function cleanState(m) {
  const s = {};
  for (const k of STATE_KEYS) {
    const v = m[k];
    if (typeof v === 'number' && isFinite(v)) s[k] = Math.max(-5000, Math.min(5000, Math.round(v * 100) / 100));
  }
  return s;
}
function okDesign(d) {
  if (d == null) return null;
  try { return JSON.stringify(d).length <= MAX_DESIGN ? d : null; } catch (e) { return null; }
}
function small(d, max) {
  if (d == null) return null;
  try { return JSON.stringify(d).length <= max ? d : null; } catch (e) { return null; }
}

function leave(c) {
  if (!c.room) return;
  const room = rooms.get(c.room);
  if (room) {
    room.delete(c);
    others(room, c).forEach(o => send(o, { t: 'leave', id: c.id }));
    const tm = metas.get(c.room);
    if (tm && tm.lead === c) {            // o líder saiu: o amigo vira líder
      const nl = [...room][0];
      if (nl) { tm.lead = nl; room.forEach(o => send(o, { t: 'lead', id: nl.id })); }
    }
    if (!room.size) { rooms.delete(c.room); metas.delete(c.room); }
  }
  c.room = null;
}

function handle(c, m) {
  if (!m || typeof m !== 'object') return;
  if (m.t === 'ping') return send(c, { t: 'pong', c: m.c });
  if (m.t === 'join') {
    if (c.room) return;
    const rn = String(m.room == null ? '' : m.room).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'lobby';
    const isTeam = rn.startsWith('eq-');
    if (isTeam) {
      if (m.team === 'join' && !rooms.has(rn)) return send(c, { t: 'err', m: 'equipe não encontrada' });
      if (m.team === 'new' && rooms.has(rn)) return send(c, { t: 'err', m: 'código em uso, crie de novo' });
    }
    const room = rooms.get(rn) || new Set();
    if (isTeam ? room.size >= TEAM_MAX : room.size >= MAX_PER_ROOM) return send(c, { t: 'err', m: isTeam ? 'equipe cheia' : 'sala cheia' });
    c.id = nextId++;
    c.name = clean(m.name, 16, 'Piloto' + c.id);
    c.design = okDesign(m.design);
    c.room = rn;
    rooms.set(rn, room);
    let tm = null;
    if (isTeam) {
      tm = metas.get(rn);
      if (!tm) { tm = { lead: c, cfg: { mode: 'free', n: 1 }, started: false }; metas.set(rn, tm); }
    }
    send(c, { t: 'welcome', id: c.id, room: rn, server: NAME, players: others(room, c).map(publicInfo), lead: tm ? tm.lead.id : 0, cfg: tm ? tm.cfg : null, started: tm ? tm.started : false });
    room.add(c);
    others(room, c).forEach(o => send(o, { t: 'join', p: publicInfo(c) }));
    return;
  }
  if (!c.room) return;
  const room = rooms.get(c.room);
  if (!room) return;
  switch (m.t) {
    case 's':
      c.s = cleanState(m);
      c.dirty = true;
      break;
    case 'design': {
      const d = okDesign(m.design);
      if (d == null) return;
      c.design = d;
      others(room, c).forEach(o => send(o, { t: 'design', id: c.id, design: d }));
      break;
    }
    case 'ev': {
      if (!EV_KINDS.has(m.k)) return;
      const tmv = metas.get(c.room);
      if (LEAD_KINDS.has(m.k) && (!tmv || tmv.lead !== c)) return;
      const d = small(m.d, m.k === 'cpus' ? 5000 : 600);
      others(room, c).forEach(o => send(o, { t: 'ev', from: c.id, k: m.k, d }));
      break;
    }
    case 'hit': {
      const to = [...room].find(o => o.id === m.to);
      if (to && to !== c) send(to, { t: 'hit', from: c.id, d: small(m.d, 600) });
      break;
    }
    case 'cfg': {                          // líder escolhe o modo
      const tm = metas.get(c.room);
      if (!tm || tm.lead !== c) return;
      tm.cfg = { mode: m.mode === 'battle' ? 'battle' : 'free', n: Math.max(1, Math.min(3, (m.n | 0) || 1)) };
      others(room, c).forEach(o => send(o, { t: 'cfg', mode: tm.cfg.mode, n: tm.cfg.n }));
      break;
    }
    case 'start': {                        // só o líder começa a partida
      const tm = metas.get(c.room);
      if (!tm || tm.lead !== c) return;
      if (m.mode) tm.cfg = { mode: m.mode === 'battle' ? 'battle' : 'free', n: Math.max(1, Math.min(3, (m.n | 0) || 1)) };
      tm.started = true;
      room.forEach(o => send(o, { t: 'start', mode: tm.cfg.mode, n: tm.cfg.n }));
      break;
    }
    case 'stop': {
      const tm = metas.get(c.room);
      if (!tm || tm.lead !== c) return;
      tm.started = false;
      others(room, c).forEach(o => send(o, { t: 'stop' }));
      break;
    }
    case 'chat': {
      const msg = String(m.m == null ? '' : m.m).slice(0, 120);
      if (msg) room.forEach(o => send(o, { t: 'chat', id: c.id, name: c.name, m: msg }));
      break;
    }
  }
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url === '/status') {
    let players = 0;
    rooms.forEach(r => (players += r.size));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({ server: NAME, rooms: rooms.size, players }));
  }
  if (url === '/' || url === '/index.html') {
    return fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(NAME + ' online'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024, perMessageDeflate: false });

wss.on('connection', ws => {
  const c = { ws, id: 0, room: null, name: '', design: null, s: null, dirty: false, bucket: MAX_MSG_PER_SEC, last: Date.now(), strikes: 0 };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw, isBinary) => {
    ws.isAlive = true;
    if (isBinary) return;
    const now = Date.now();
    c.bucket = Math.min(MAX_MSG_PER_SEC, c.bucket + ((now - c.last) / 1000) * MAX_MSG_PER_SEC);
    c.last = now;
    if (c.bucket < 1) { if (++c.strikes > 300) ws.close(1008, 'flood'); return; }
    c.bucket--;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    handle(c, m);
  });
  ws.on('close', () => leave(c));
  ws.on('error', () => {});
});

// envia o estado dos jogadores que mudaram, para os outros da sala
setInterval(() => {
  rooms.forEach(room => {
    const dirty = [...room].filter(p => p.dirty && p.s);
    if (!dirty.length) return;
    room.forEach(p => {
      const list = dirty.filter(x => x !== p).map(x => [x.id, x.s]);
      if (list.length) send(p, { t: 'snap', p: list });
    });
    dirty.forEach(p => { p.dirty = false; });
  });
}, TICK_MS);

// mantém as conexões vivas (o Render derruba conexões ociosas)
setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 15000);

server.listen(PORT, '0.0.0.0', () => console.log(NAME + ' ouvindo na porta ' + PORT));
process.on('SIGTERM', () => { wss.close(); server.close(() => process.exit(0)); });
