'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = __dirname;
// Раздаём только эти файлы (server.js и package.json наружу не отдаются)
const ALLOWED = new Set(['index.html', 'manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// ---------- HTTP: отдаём файлы из ./public ----------
const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  if (urlPath === '/') urlPath = '/index.html';
  const name = urlPath.replace(/^\/+/, '');
  if (!ALLOWED.has(name)) { res.writeHead(404); return res.end('Not found'); }
  const file = path.join(PUBLIC, name);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' };
    if (path.basename(file) === 'sw.js') headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    res.end(data);
  });
});

// ---------- WebSocket: комнаты ----------
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const rooms = new Map(); // code -> { tokens:{w,b}, sockets:{w,b}, state, touched }
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
}
const newToken = () => crypto.randomBytes(12).toString('hex');
const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const other = c => (c === 'w' ? 'b' : 'w');
const isOpen = ws => !!ws && ws.readyState === 1;

function attach(ws, room, code, color) {
  const old = room.sockets[color];
  if (old && old !== ws) { old.room = null; old.close(); }
  room.sockets[color] = ws;
  ws.room = code;
  ws.color = color;
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') return;

    if (msg.type === 'create') {
      const code = newCode();
      const room = { tokens: { w: newToken(), b: null }, sockets: { w: null, b: null }, state: null, chat: [], touched: Date.now() };
      rooms.set(code, room);
      attach(ws, room, code, 'w');
      return send(ws, { type: 'joined', room: code, token: room.tokens.w, color: 'w', opponent: false, state: null, chat: [] });
    }

    if (msg.type === 'join') {
      const code = String(msg.room || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) return send(ws, { type: 'error', message: 'Комната не найдена.' });
      if (room.tokens.b) return send(ws, { type: 'error', message: 'В комнате уже есть два игрока.' });
      room.tokens.b = newToken();
      room.touched = Date.now();
      attach(ws, room, code, 'b');
      send(ws, { type: 'joined', room: code, token: room.tokens.b, color: 'b', opponent: isOpen(room.sockets.w), state: room.state, chat: room.chat });
      return send(room.sockets.w, { type: 'opponent', connected: true });
    }

    if (msg.type === 'rejoin') {
      const code = String(msg.room || '').toUpperCase();
      const room = rooms.get(code);
      const color = room && (room.tokens.w === msg.token ? 'w' : room.tokens.b === msg.token ? 'b' : null);
      if (!room || !color) return send(ws, { type: 'error', fatal: true, message: 'Комната больше не существует.' });
      room.touched = Date.now();
      attach(ws, room, code, color);
      send(ws, { type: 'joined', room: code, token: msg.token, color, opponent: isOpen(room.sockets[other(color)]), state: room.state, chat: room.chat });
      return send(room.sockets[other(color)], { type: 'opponent', connected: true });
    }

    // Дальше — только для игроков в комнате
    const room = ws.room && rooms.get(ws.room);
    if (!room) return;
    room.touched = Date.now();

    if (msg.type === 'state') {
      const st = msg.state;
      const expected = room.state ? room.state.turn : 'w';
      if (!st || typeof st !== 'object' || expected !== ws.color || st.turn !== other(ws.color)) {
        // Рассинхрон или чужой ход: возвращаем актуальное состояние
        return send(ws, room.state ? { type: 'state', state: room.state } : { type: 'reset' });
      }
      room.state = st;
      return send(room.sockets[other(ws.color)], { type: 'state', state: st });
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) return;
      const now = Date.now();
      ws.chatTimes = (ws.chatTimes || []).filter(t => now - t < 5000);
      if (ws.chatTimes.length >= 5) return send(ws, { type: 'chat_limit' }); // не больше 5 сообщений за 5 секунд
      ws.chatTimes.push(now);
      const entry = { from: ws.color, text, ts: now };
      room.chat.push(entry);
      if (room.chat.length > 50) room.chat.shift();
      send(room.sockets.w, { type: 'chat', ...entry });
      send(room.sockets.b, { type: 'chat', ...entry });
      return;
    }

    if (msg.type === 'reset') {
      room.state = null;
      send(room.sockets.w, { type: 'reset' });
      send(room.sockets.b, { type: 'reset' });
    }
  });

  ws.on('close', () => {
    const room = ws.room && rooms.get(ws.room);
    if (!room || room.sockets[ws.color] !== ws) return;
    room.sockets[ws.color] = null;
    send(room.sockets[other(ws.color)], { type: 'opponent', connected: false });
  });
});

// Проверка живых соединений и уборка старых комнат
setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (!isOpen(room.sockets.w) && !isOpen(room.sockets.b) && now - room.touched > 6 * 3600 * 1000) rooms.delete(code);
  }
}, 30000);

server.listen(PORT, () => console.log(`Сервер запущен: http://localhost:${PORT}`));
