'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const WS_PATH = '/ws';
const DAMAGE = 20;
const SHOT_COOLDOWN_MS = 350;
const MAX_ROOMS = 100;
const MAX_CONNECTIONS = 120;
const ROOM_TTL_MS = 30 * 60 * 1000;
const COLORS = ['#35d6ff', '#ff526e', '#f7c948', '#a78bfa'];
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || 'https://shooter-easy.onrender.com').replace(/\/+$/, '');

const MODES = {
  duel: { label: '1 на 1', max: 2 },
  ffa: { label: 'Каждый сам за себя', max: 4 },
  teams: { label: '2 на 2', max: 4 }
};

const rooms = new Map();
const clients = new Set();

const EXTRA_ORIGINS = String(process.env.CORS_ORIGINS || '')
  .split(',')
  .map(function (s) { return s.trim(); })
  .filter(Boolean);

const ALLOWED_ORIGINS = new Set([
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  ...EXTRA_ORIGINS
]);

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function cleanName(value) {
  return String(value || '')
    .replace(/[<>\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20);
}

function makeRoomId() {
  let id;
  do {
    id = String(100000 + crypto.randomInt(900000));
  } while (rooms.has(id));
  return id;
}

function publicRoom(room) {
  return {
    id: room.id,
    hostName: room.players[0] ? room.players[0].name : room.hostName,
    mode: room.mode,
    modeLabel: MODES[room.mode].label,
    players: room.players.length,
    maxPlayers: MODES[room.mode].max,
    status: room.status
  };
}

function publicPlayers(room) {
  return room.players.map(function (p) {
    return {
      id: p.id,
      name: p.name,
      hp: p.hp,
      color: p.color,
      team: p.team,
      isHost: p.id === room.hostId,
      online: p.ws.readyState === WebSocket.OPEN,
      markerUrl:
        PUBLIC_BASE_URL +
        '/marker?room=' +
        encodeURIComponent(room.id) +
        '&player=' +
        encodeURIComponent(p.id)
    };
  });
}

function broadcast(room, data) {
  const raw = JSON.stringify(data);
  room.players.forEach(function (p) {
    if (p.ws.readyState === WebSocket.OPEN) p.ws.send(raw);
  });
}

function sendRoomUpdate(room) {
  broadcast(room, {
    type: 'room:update',
    room: publicRoom(room),
    players: publicPlayers(room)
  });
}

function listRooms(q) {
  const query = String(q || '').trim().toLowerCase();
  return Array.from(rooms.values())
    .filter(function (r) {
      return r.status === 'waiting' && r.players.length < MODES[r.mode].max;
    })
    .filter(function (r) {
      return (
        !query ||
        r.id.toLowerCase().includes(query) ||
        r.hostName.toLowerCase().includes(query) ||
        r.players.some(function (p) {
          return p.name.toLowerCase().includes(query);
        })
      );
    })
    .sort(function (a, b) {
      return b.createdAt - a.createdAt;
    })
    .slice(0, 50)
    .map(publicRoom);
}

function sendError(ws, message) {
  send(ws, { type: 'error', message: message });
}

function leaveRoom(ws) {
  if (!ws.roomId) return;
  const room = rooms.get(ws.roomId);
  const leavingId = ws.playerId;
  ws.roomId = null;
  ws.playerId = null;
  if (!room) return;

  const leaving = room.players.find(function (p) {
    return p.id === leavingId;
  });
  room.players = room.players.filter(function (p) {
    return p.id !== leavingId;
  });

  if (!room.players.length) {
    rooms.delete(room.id);
    return;
  }

  if (room.hostId === leavingId) {
    room.hostId = room.players[0].id;
    room.hostName = room.players[0].name;
  }

  room.status = 'waiting';
  room.players.forEach(function (p) {
    p.hp = 100;
    p.lastHitAt = 0;
    p.team = null;
  });

  broadcast(room, {
    type: 'room:player-left',
    playerId: leavingId,
    playerName: leaving ? leaving.name : 'Игрок'
  });
  sendRoomUpdate(room);
}

function createRoom(ws, msg) {
  const name = cleanName(msg.playerName);
  const mode = String(msg.mode || 'duel');
  if (name.length < 2) return sendError(ws, 'Имя должно содержать минимум 2 символа.');
  if (!MODES[mode]) return sendError(ws, 'Неизвестный игровой режим.');
  if (rooms.size >= MAX_ROOMS) return sendError(ws, 'Слишком много комнат. Попробуй позже.');

  leaveRoom(ws);

  const id = makeRoomId();
  const player = {
    id: crypto.randomUUID(),
    name: name,
    hp: 100,
    color: COLORS[0],
    team: null,
    ws: ws,
    lastHitAt: 0
  };
  const room = {
    id: id,
    mode: mode,
    hostId: player.id,
    hostName: name,
    players: [player],
    status: 'waiting',
    createdAt: Date.now()
  };

  rooms.set(id, room);
  ws.roomId = id;
  ws.playerId = player.id;

  send(ws, { type: 'room:created', room: publicRoom(room), playerId: player.id });
  sendRoomUpdate(room);
}

function joinRoom(ws, msg) {
  const id = String(msg.roomId || '').trim().toUpperCase();
  const name = cleanName(msg.playerName);
  const room = rooms.get(id);

  if (name.length < 2) return sendError(ws, 'Имя должно содержать минимум 2 символа.');
  if (!room || room.status !== 'waiting') {
    return sendError(ws, 'Лобби не найдено или матч уже начался.');
  }
  if (room.players.length >= MODES[room.mode].max) {
    return sendError(ws, 'Лобби уже заполнено.');
  }
  if (
    room.players.some(function (p) {
      return p.name.toLowerCase() === name.toLowerCase();
    })
  ) {
    return sendError(ws, 'В лобби уже есть игрок с таким именем.');
  }

  leaveRoom(ws);

  const player = {
    id: crypto.randomUUID(),
    name: name,
    hp: 100,
    color: COLORS[room.players.length % COLORS.length],
    team: null,
    ws: ws,
    lastHitAt: 0
  };

  room.players.push(player);
  ws.roomId = id;
  ws.playerId = player.id;

  send(ws, { type: 'room:joined', room: publicRoom(room), playerId: player.id });
  sendRoomUpdate(room);
  startRoom(room);
}

function startRoom(room) {
  if (room.status !== 'waiting' || room.players.length !== MODES[room.mode].max) return;

  if (room.mode === 'teams') {
    room.players.forEach(function (p, index) {
      p.team = index % 2 === 0 ? 'blue' : 'red';
    });
  }

  room.status = 'playing';
  room.players.forEach(function (p) {
    p.hp = 100;
    p.lastHitAt = 0;
  });

  broadcast(room, {
    type: 'game:start',
    room: publicRoom(room),
    players: publicPlayers(room),
    damage: DAMAGE
  });
}

function endRoom(room, winnerId) {
  room.status = 'finished';
  broadcast(room, {
    type: 'game:end',
    winnerId: winnerId || null,
    players: publicPlayers(room)
  });
}

function applyHit(ws, msg) {
  const room = rooms.get(ws.roomId);
  if (!room || room.status !== 'playing') return sendError(ws, 'Матч ещё не начался.');

  const attacker = room.players.find(function (p) {
    return p.id === ws.playerId;
  });
  const target = room.players.find(function (p) {
    return p.id === String(msg.targetId || '');
  });

  if (!attacker || !target || attacker.id === target.id) return;
  if (room.mode === 'teams' && attacker.team === target.team) return;

  const now = Date.now();
  if (now - attacker.lastHitAt < SHOT_COOLDOWN_MS) return;
  attacker.lastHitAt = now;

  if (target.hp <= 0) return;

  target.hp = Math.max(0, target.hp - DAMAGE);

  broadcast(room, {
    type: 'game:hit',
    attackerId: attacker.id,
    attackerName: attacker.name,
    targetId: target.id,
    targetName: target.name,
    damage: DAMAGE,
    targetHp: target.hp,
    at: Date.now()
  });

  broadcast(room, { type: 'game:state', players: publicPlayers(room) });

  if (room.mode === 'ffa') {
    const alive = room.players.filter(function (p) {
      return p.hp > 0;
    });
    if (alive.length <= 1) endRoom(room, alive[0] ? alive[0].id : null);
  } else {
    const aliveTeams = new Set(
      room.players
        .filter(function (p) {
          return p.hp > 0;
        })
        .map(function (p) {
          return room.mode === 'teams' ? p.team : p.id;
        })
    );

    if (aliveTeams.size <= 1) {
      const winner = room.players.find(function (p) {
        return p.hp > 0;
      });
      endRoom(room, winner ? (room.mode === 'teams' ? winner.team : winner.id) : null);
    }
  }
}

function handleMessage(ws, raw) {
  if (Buffer.byteLength(raw) > 8192) return sendError(ws, 'Слишком большое сообщение.');

  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch (_) {
    return sendError(ws, 'Некорректный JSON.');
  }

  if (!msg || typeof msg.type !== 'string') return;

  switch (msg.type) {
    case 'rooms:list':
      send(ws, { type: 'rooms:list', rooms: listRooms(msg.query) });
      break;
    case 'room:create':
      createRoom(ws, msg);
      break;
    case 'room:join':
      joinRoom(ws, msg);
      break;
    case 'room:leave':
      leaveRoom(ws);
      send(ws, { type: 'room:left' });
      break;
    case 'game:leave':
      leaveRoom(ws);
      break;
    case 'game:hit':
      applyHit(ws, msg);
      break;
    case 'ping':
      send(ws, { type: 'pong', at: Date.now() });
      break;
    default:
      sendError(ws, 'Неизвестная команда.');
  }
}

const server = http.createServer(function (req, res) {
  applyCors(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));

  if (url.pathname === '/' || url.pathname === '/healthz') {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    return res.end(
      JSON.stringify({
        ok: true,
        service: 'irlshooter-server-v2',
        rooms: rooms.size,
        ws: WS_PATH
      })
    );
  }

  if (url.pathname === '/api/rooms') {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    return res.end(JSON.stringify({ rooms: listRooms(url.searchParams.get('q')) }));
  }

  if (url.pathname === '/marker') {
    const room = rooms.get(String(url.searchParams.get('room') || '').toUpperCase());
    const player =
      room &&
      room.players.find(function (p) {
        return p.id === url.searchParams.get('player');
      });

    if (!room || !player) {
      res.writeHead(404, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store'
      });
      return res.end('Marker not found. Join the room first.');
    }

    const color = COLORS.includes(player.color) ? player.color : COLORS[0];
    const safeName = player.name.replace(/[&<>"']/g, function (c) {
      if (c === '&') return '&amp;';
      if (c === '<') return '&lt;';
      if (c === '>') return '&gt;';
      if (c === '"') return '&quot;';
      return '&#39;';
    });

    const html =
      '<!doctype html><html lang="ru"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">' +
      '<meta name="theme-color" content="' +
      color +
      '"><title>IRLShooter marker</title>' +
      '<style>*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden}' +
      'body{background:' +
      color +
      ';display:grid;place-items:center;font-family:Arial,sans-serif}' +
      '.frame{width:min(72vmin,72vw);height:min(72vmin,72vw);background:' +
      color +
      ';border:clamp(12px,4vmin,28px) solid #fff;border-radius:20%;box-shadow:0 0 0 5px #101820,0 12px 40px #0005}' +
      '.label{position:fixed;left:0;right:0;bottom:env(safe-area-inset-bottom,12px);text-align:center;color:#101820;font-weight:900;font-size:clamp(14px,4vw,25px);letter-spacing:2px}' +
      '.name{display:block;font-size:.55em;letter-spacing:1px;margin-top:8px}</style></head><body>' +
      '<div class="frame"></div><div class="label">IRLSHOOTER MARKER<span class="name">' +
      safeName +
      '</span></div></body></html>';

    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
    });
    return res.end(html);
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const wss = new WebSocketServer({
  server: server,
  path: WS_PATH,
  maxPayload: 8192,
  perMessageDeflate: false
});

wss.on('connection', function (ws) {
  if (clients.size >= MAX_CONNECTIONS) return ws.close(1013, 'Server busy');

  clients.add(ws);
  ws.isAlive = true;
  ws.roomId = null;
  ws.playerId = null;

  ws.on('pong', function () {
    ws.isAlive = true;
  });
  ws.on('message', function (raw) {
    handleMessage(ws, raw);
  });
  ws.on('close', function () {
    clients.delete(ws);
    leaveRoom(ws);
  });
  ws.on('error', function () {
    clients.delete(ws);
    leaveRoom(ws);
  });

  send(ws, { type: 'connected', protocol: 2, damage: DAMAGE });
});

const heartbeat = setInterval(function () {
  wss.clients.forEach(function (ws) {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

const cleanup = setInterval(function () {
  const now = Date.now();
  rooms.forEach(function (room, id) {
    if (now - room.createdAt > ROOM_TTL_MS && room.status !== 'playing') {
      room.players.forEach(function (p) {
        p.ws.roomId = null;
        p.ws.playerId = null;
        send(p.ws, { type: 'room:expired' });
      });
      rooms.delete(id);
    }
  });
}, 60000);

server.listen(PORT, '0.0.0.0', function () {
  console.log('IRLShooter server v2 on port ' + PORT + '; WebSocket: ' + WS_PATH);
});

function shutdown() {
  clearInterval(heartbeat);
  clearInterval(cleanup);
  wss.clients.forEach(function (ws) {
    ws.close(1001, 'Server shutdown');
  });
  server.close(function () {
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
