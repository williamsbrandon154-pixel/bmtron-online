const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));

const TICK_RATE = 15;
const COLORS = [
  '#FF0000', '#00FF00', '#0088FF', '#FFFF00', '#FF00FF', '#00FFFF',
  '#FF8800', '#88FF00', '#0044FF', '#FF0088', '#00FF88', '#8800FF',
  '#FFAA44', '#44FFAA', '#AA44FF', '#FF4444', '#44FF44', '#4444FF',
  '#FFDD00', '#DD00FF'
];

const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

function createRoom(width, height, maxPlayers, roundsToWin) {
  const code = generateRoomCode();
  const room = {
    code,
    width,
    height,
    maxPlayers: Math.min(maxPlayers, 20),
    roundsToWin: Math.max(1, Math.min(50, roundsToWin)),
    players: new Map(),
    state: 'lobby',
    trails: [],
    gameLoop: null,
    countdown: null,
    roundNumber: 0
  };
  rooms.set(code, room);
  return room;
}

function addPlayer(room, ws, name) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const colorIndex = room.players.size;
  const player = {
    id,
    name: name.slice(0, 16),
    color: COLORS[colorIndex % COLORS.length],
    ws,
    x: 0,
    y: 0,
    dx: 0,
    dy: 0,
    alive: true,
    score: 0,
    ready: false
  };
  room.players.set(id, player);
  ws.playerId = id;
  ws.roomCode = room.code;
  return player;
}

function spawnPlayers(room) {
  const players = Array.from(room.players.values());
  const count = players.length;
  const margin = 5;
  const cx = Math.floor(room.width / 2);
  const cy = Math.floor(room.height / 2);
  const radius = Math.min(cx, cy) - margin;

  players.forEach((p, i) => {
    const angle = (2 * Math.PI * i) / count;
    p.x = Math.floor(cx + radius * Math.cos(angle));
    p.y = Math.floor(cy + radius * Math.sin(angle));
    const toCenter = Math.atan2(cy - p.y, cx - p.x);
    const snapped = Math.round(toCenter / (Math.PI / 2)) * (Math.PI / 2);
    p.dx = Math.round(Math.cos(snapped));
    p.dy = Math.round(Math.sin(snapped));
    if (p.dx === 0 && p.dy === 0) p.dx = 1;
    p.alive = true;
  });
}

function broadcastToRoom(room, msg) {
  const data = JSON.stringify(msg);
  room.players.forEach(p => {
    if (p.ws.readyState === WebSocket.OPEN) p.ws.send(data);
  });
}

function getRoomInfo(room) {
  return {
    code: room.code,
    width: room.width,
    height: room.height,
    maxPlayers: room.maxPlayers,
    roundsToWin: room.roundsToWin,
    players: Array.from(room.players.values()).map(p => ({
      id: p.id, name: p.name, color: p.color, score: p.score, ready: p.ready
    }))
  };
}

function getGameState(room) {
  return {
    type: 'game',
    width: room.width,
    height: room.height,
    players: Array.from(room.players.values()).map(p => ({
      id: p.id, name: p.name, color: p.color, x: p.x, y: p.y,
      dx: p.dx, dy: p.dy, alive: p.alive, score: p.score
    })),
    trails: room.trails
  };
}

function startCountdown(room) {
  room.state = 'countdown';
  room.roundNumber++;
  room.trails = [];
  spawnPlayers(room);

  let count = 3;
  broadcastToRoom(room, { type: 'countdown', count, gameState: getGameState(room) });

  room.countdown = setInterval(() => {
    count--;
    if (count > 0) {
      broadcastToRoom(room, { type: 'countdown', count });
    } else {
      clearInterval(room.countdown);
      room.countdown = null;
      startGame(room);
    }
  }, 1000);
}

function startGame(room) {
  room.state = 'playing';
  broadcastToRoom(room, { type: 'start' });

  room.gameLoop = setInterval(() => tick(room), 1000 / TICK_RATE);
}

function tick(room) {
  const players = Array.from(room.players.values());
  const alivePlayers = players.filter(p => p.alive);

  alivePlayers.forEach(p => {
    p.x += p.dx;
    p.y += p.dy;
  });

  alivePlayers.forEach(p => {
    if (p.x < 0 || p.x >= room.width || p.y < 0 || p.y >= room.height) {
      p.alive = false;
      return;
    }
    for (const trail of room.trails) {
      if (trail.x === p.x && trail.y === p.y) {
        p.alive = false;
        return;
      }
    }
    for (const other of alivePlayers) {
      if (other.id !== p.id && other.x === p.x && other.y === p.y) {
        p.alive = false;
        other.alive = false;
      }
    }
  });

  alivePlayers.forEach(p => {
    if (p.alive) {
      room.trails.push({ x: p.x, y: p.y, color: p.color });
    }
  });

  const stillAlive = players.filter(p => p.alive);

  broadcastToRoom(room, { type: 'tick', gameState: getGameState(room) });

  if (stillAlive.length <= 1) {
    endRound(room, stillAlive[0] || null);
  }
}

function endRound(room, winner) {
  clearInterval(room.gameLoop);
  room.gameLoop = null;

  if (winner) winner.score++;

  const playerList = Array.from(room.players.values()).map(p => ({
    id: p.id, name: p.name, color: p.color, score: p.score
  }));

  if (winner && winner.score >= room.roundsToWin) {
    room.state = 'lobby';
    broadcastToRoom(room, {
      type: 'gameOver',
      winner: { id: winner.id, name: winner.name, color: winner.color },
      players: playerList
    });
    room.players.forEach(p => { p.score = 0; p.ready = false; });
    room.roundNumber = 0;
  } else {
    room.state = 'roundEnd';
    broadcastToRoom(room, {
      type: 'roundEnd',
      round: room.roundNumber,
      roundsToWin: room.roundsToWin,
      winner: winner ? { id: winner.id, name: winner.name, color: winner.color } : null,
      players: playerList
    });
    room.players.forEach(p => p.ready = false);
  }
}

function cleanupRoom(room) {
  if (room.gameLoop) clearInterval(room.gameLoop);
  if (room.countdown) clearInterval(room.countdown);
  rooms.delete(room.code);
}

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {
      case 'create': {
        const width = Math.max(20, Math.min(200, parseInt(msg.width) || 80));
        const height = Math.max(20, Math.min(200, parseInt(msg.height) || 60));
        const maxPlayers = Math.max(2, Math.min(20, parseInt(msg.maxPlayers) || 10));
        const roundsToWin = Math.max(1, Math.min(50, parseInt(msg.roundsToWin) || 5));
        const room = createRoom(width, height, maxPlayers, roundsToWin);
        const player = addPlayer(room, ws, msg.name || 'Player');
        ws.send(JSON.stringify({ type: 'joined', playerId: player.id, ...getRoomInfo(room) }));
        break;
      }
      case 'join': {
        const code = (msg.code || '').toUpperCase().trim();
        const room = rooms.get(code);
        if (!room) { ws.send(JSON.stringify({ type: 'error', message: 'Room not found' })); break; }
        if (room.players.size >= room.maxPlayers) { ws.send(JSON.stringify({ type: 'error', message: 'Room is full' })); break; }
        if (room.state !== 'lobby' && room.state !== 'roundEnd') { ws.send(JSON.stringify({ type: 'error', message: 'Game in progress' })); break; }
        const player = addPlayer(room, ws, msg.name || 'Player');
        ws.send(JSON.stringify({ type: 'joined', playerId: player.id, ...getRoomInfo(room) }));
        broadcastToRoom(room, { type: 'lobby', ...getRoomInfo(room) });
        break;
      }
      case 'ready': {
        const room = rooms.get(ws.roomCode);
        if (!room) break;
        const player = room.players.get(ws.playerId);
        if (!player) break;
        player.ready = !player.ready;
        broadcastToRoom(room, { type: 'lobby', ...getRoomInfo(room) });

        const players = Array.from(room.players.values());
        if (players.length >= 2 && players.every(p => p.ready)) {
          startCountdown(room);
        }
        break;
      }
      case 'direction': {
        const room = rooms.get(ws.roomCode);
        if (!room || room.state !== 'playing') break;
        const player = room.players.get(ws.playerId);
        if (!player || !player.alive) break;
        const { dx, dy } = msg;
        if (Math.abs(dx) + Math.abs(dy) !== 1) break;
        if (player.dx + dx === 0 && player.dy + dy === 0) break;
        player.dx = dx;
        player.dy = dy;
        break;
      }
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    room.players.delete(ws.playerId);
    if (room.players.size === 0) {
      cleanupRoom(room);
    } else {
      broadcastToRoom(room, { type: 'lobby', ...getRoomInfo(room) });
      if (room.state === 'playing') {
        const alive = Array.from(room.players.values()).filter(p => p.alive);
        if (alive.length <= 1) endRound(room, alive[0] || null);
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`BMTron server running on port ${PORT}`);
});
