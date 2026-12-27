const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});

const wss = new WebSocket.Server({ server });

// roomCode -> { host, guest }
const rooms = new Map();

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode() {
  let s = '';
  for (let i = 0; i < 4; i++) s += CHARS[(Math.random() * CHARS.length) | 0];
  return s;
}

wss.on('connection', (ws) => {
  ws.roomCode = null;
  ws.role = null;

  ws.on('message', (data) => {
    // Быстрый путь: игрок уже в комнате → просто пересылаем сырые байты
    if (ws.roomCode) {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      const partner = ws.role === 'host' ? room.guest : room.host;
      if (partner && partner.readyState === 1) partner.send(data);
      return;
    }

    // Медленный путь: только первое сообщение (host / join)
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    if (msg.type === 'host') {
      let code;
      do { code = makeCode(); } while (rooms.has(code));
      rooms.set(code, { host: ws, guest: null });
      ws.roomCode = code;
      ws.role = 'host';
      ws.send(JSON.stringify({ type: 'hosted', code }));
    } else if (msg.type === 'join') {
      const room = rooms.get(msg.code);
      if (!room || room.guest) {
        ws.send(JSON.stringify({ type: 'error', message: 'no room' }));
        return;
      }
      room.guest = ws;
      ws.roomCode = msg.code;
      ws.role = 'guest';
      room.host.send('{"type":"peer_joined"}');
      ws.send('{"type":"joined"}');
    }
  });

  ws.on('close', () => {
    if (!ws.roomCode) return;
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    const partner = ws.role === 'host' ? room.guest : room.host;
    if (partner && partner.readyState === 1) {
      partner.send('{"type":"peer_left"}');
    }
    if (ws.role === 'host') rooms.delete(ws.roomCode);
    else room.guest = null;
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('relay on', PORT);
});
