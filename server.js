const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const { Pool } = require('pg');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

// --- PostgreSQL (Neon) Setup ---
const rawDbUrl = process.env.DATABASE_URL || '';
const cleanDbUrl = rawDbUrl.replace(/([?&])channel_binding=require(&?)/, (_, p1, p2) => (p2 ? p1 : ''));

const pool = cleanDbUrl
  ? new Pool({
      connectionString: cleanDbUrl,
      ssl: { rejectUnauthorized: false }
    })
  : null;

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

async function initDB() {
  if (!pool) {
    console.warn('WARNING: DATABASE_URL is not set. Stats, matches, banner, and feedback will not persist.');
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS players (
      id SERIAL PRIMARY KEY,
      name_lower TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      games_played INT DEFAULT 0,
      wins INT DEFAULT 0,
      first_seen TIMESTAMPTZ DEFAULT NOW(),
      last_seen TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS matches (
      id SERIAL PRIMARY KEY,
      room_code TEXT NOT NULL,
      player1_name TEXT NOT NULL,
      player2_name TEXT NOT NULL,
      player1_score INT DEFAULT 0,
      player2_score INT DEFAULT 0,
      rounds_played INT DEFAULT 0,
      last_winner TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS feedback (
      id SERIAL PRIMARY KEY,
      player_name TEXT NOT NULL,
      email TEXT DEFAULT '',
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Safe migration for existing databases
  await pool.query(`
    ALTER TABLE feedback ADD COLUMN IF NOT EXISTS email TEXT DEFAULT '';
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL
    );
  `);

  await pool.query(`
    INSERT INTO settings (key, value)
    VALUES ('banner', '{"enabled": false, "text": ""}'::jsonb)
    ON CONFLICT (key) DO NOTHING;
  `);

  console.log('Database tables initialized successfully.');
}

initDB().catch((err) => console.error('Database init error:', err));

async function upsertPlayer(name, { incrementGames = false, incrementWins = false } = {}) {
  if (!pool || !name) return;
  const clean = name.trim().slice(0, 20);
  if (!clean) return;
  const lower = clean.toLowerCase();
  try {
    await pool.query(
      `INSERT INTO players (name_lower, display_name, games_played, wins, first_seen, last_seen)
       VALUES ($1, $2, $3, $4, NOW(), NOW())
       ON CONFLICT (name_lower) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         games_played = players.games_played + $3,
         wins = players.wins + $4,
         last_seen = NOW()`,
      [lower, clean, incrementGames ? 1 : 0, incrementWins ? 1 : 0]
    );
  } catch (err) {
    console.error('upsertPlayer error:', err.message);
  }
}

async function createMatchRecord(roomCode, p1Name, p2Name) {
  if (!pool) return null;
  try {
    const res = await pool.query(
      `INSERT INTO matches (room_code, player1_name, player2_name)
       VALUES ($1, $2, $3) RETURNING id`,
      [roomCode, p1Name, p2Name]
    );
    return res.rows[0].id;
  } catch (err) {
    console.error('createMatchRecord error:', err.message);
    return null;
  }
}

async function updateMatchRecord(matchId, p1Score, p2Score, lastWinner) {
  if (!pool || !matchId) return;
  try {
    await pool.query(
      `UPDATE matches
       SET player1_score = $1,
           player2_score = $2,
           rounds_played = rounds_played + 1,
           last_winner = $3,
           updated_at = NOW()
       WHERE id = $4`,
      [p1Score, p2Score, lastWinner, matchId]
    );
  } catch (err) {
    console.error('updateMatchRecord error:', err.message);
  }
}

// --- Public REST Endpoints ---
app.get('/api/public-info', async (req, res) => {
  if (!pool) {
    return res.json({ totalPlayers: 0, banner: { enabled: false, text: '' } });
  }
  try {
    const [playersRes, bannerRes] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM players'),
      pool.query("SELECT value FROM settings WHERE key = 'banner'")
    ]);
    res.json({
      totalPlayers: playersRes.rows[0]?.count || 0,
      banner: bannerRes.rows[0]?.value || { enabled: false, text: '' }
    });
  } catch (err) {
    console.error('public-info error:', err.message);
    res.status(500).json({ error: 'Failed to load info' });
  }
});

app.post('/api/feedback', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const playerName = (req.body.playerName || '').toString().trim().slice(0, 30);
  const email = (req.body.email || '').toString().trim().slice(0, 100);
  const message = (req.body.message || '').toString().trim().slice(0, 500);

  if (!playerName) return res.status(400).json({ error: 'Name is required.' });
  if (!message) return res.status(400).json({ error: 'Feedback message is required.' });

  try {
    await pool.query(
      'INSERT INTO feedback (player_name, email, message) VALUES ($1, $2, $3)',
      [playerName, email, message]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('feedback error:', err.message);
    res.status(500).json({ error: 'Failed to save feedback' });
  }
});

// --- Admin Auth Middleware ---
function requireAdmin(req, res, next) {
  const pass = req.headers['x-admin-password'];
  if (!pass || pass !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized: Invalid admin password.' });
  }
  next();
}

// --- Admin REST Endpoints ---
app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const [playersCount, matchesCount, feedbackCount, players, matches, feedback, bannerRes] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM players'),
      pool.query('SELECT COUNT(*)::int AS count FROM matches'),
      pool.query('SELECT COUNT(*)::int AS count FROM feedback'),
      pool.query('SELECT display_name, games_played, wins, first_seen, last_seen FROM players ORDER BY last_seen DESC LIMIT 200'),
      pool.query('SELECT id, room_code, player1_name, player2_name, player1_score, player2_score, rounds_played, last_winner, created_at, updated_at FROM matches ORDER BY updated_at DESC LIMIT 200'),
      pool.query('SELECT id, player_name, email, message, created_at FROM feedback ORDER BY created_at DESC LIMIT 200'),
      pool.query("SELECT value FROM settings WHERE key = 'banner'")
    ]);

    res.json({
      stats: {
        totalPlayers: playersCount.rows[0]?.count || 0,
        totalMatches: matchesCount.rows[0]?.count || 0,
        totalFeedback: feedbackCount.rows[0]?.count || 0,
        activeRooms: Object.keys(rooms).length
      },
      players: players.rows,
      matches: matches.rows,
      feedback: feedback.rows,
      banner: bannerRes.rows[0]?.value || { enabled: false, text: '' }
    });
  } catch (err) {
    console.error('admin dashboard error:', err.message);
    res.status(500).json({ error: 'Failed to fetch dashboard data' });
  }
});

app.post('/api/admin/banner', requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const enabled = Boolean(req.body.enabled);
  const text = (req.body.text || '').toString().trim().slice(0, 200);
  const banner = { enabled, text };

  try {
    await pool.query(
      `INSERT INTO settings (key, value)
       VALUES ('banner', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(banner)]
    );
    io.emit('banner_update', banner);
    res.json({ success: true, banner });
  } catch (err) {
    console.error('banner update error:', err.message);
    res.status(500).json({ error: 'Failed to update banner' });
  }
});

app.delete('/api/admin/feedback/:id', requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });

  try {
    await pool.query('DELETE FROM feedback WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete feedback' });
  }
});

// --- Game Logic & Socket.IO ---
const rooms = {};

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function checkWin(board) {
  const lines = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8],
    [0, 3, 6], [1, 4, 7], [2, 5, 8],
    [0, 4, 8], [2, 4, 6]
  ];
  for (const [a, b, c] of lines) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a], line: [a, b, c] };
    }
  }
  return null;
}

function getFormattedScores(room) {
  const px = room.players.find(p => p.symbol === 'X');
  const po = room.players.find(p => p.symbol === 'O');

  return {
    X: px ? (room.scores[px.id] || 0) : 0,
    O: po ? (room.scores[po.id] || 0) : 0
  };
}

io.on('connection', (socket) => {
  socket.on('create_room', async ({ playerName }) => {
    const cleanName = (playerName || 'Player 1').trim().slice(0, 20);
    let code;
    do { code = generateRoomCode(); } while (rooms[code]);

    rooms[code] = {
      code,
      players: [{ id: socket.id, name: cleanName, symbol: 'X' }],
      board: Array(9).fill(null),
      current: 'X',
      scores: { [socket.id]: 0 },
      gameOver: false,
      lastWinner: null,
      disconnectTimers: {},
      matchId: null
    };

    socket.join(code);
    socket.roomCode = code;
    socket.emit('room_created', { code, playerName: cleanName });

    upsertPlayer(cleanName);
  });

  socket.on('join_room', async ({ code, playerName }) => {
    if (!code || typeof code !== 'string') {
      return socket.emit('error', { message: 'Invalid room code.' });
    }

    const upperCode = code.trim().toUpperCase();
    const room = rooms[upperCode];

    if (!room) return socket.emit('error', { message: 'Room not found.' });
    if (room.players.some(p => p.id === socket.id)) return;
    if (room.players.length >= 2) return socket.emit('error', { message: 'Room is full.' });

    const cleanName = (playerName || 'Player 2').trim().slice(0, 20);
    room.players.push({ id: socket.id, name: cleanName, symbol: 'O' });
    room.scores[socket.id] = 0;

    socket.join(upperCode);
    socket.roomCode = upperCode;

    const p1 = room.players[0];
    const p2 = room.players[1];
    const scores = getFormattedScores(room);

    upsertPlayer(p2.name);
    room.matchId = await createMatchRecord(upperCode, p1.name, p2.name);

    io.to(p1.id).emit('game_start', {
      symbol: p1.symbol,
      myName: p1.name,
      opponentName: p2.name,
      board: room.board,
      current: room.current,
      scores
    });

    io.to(p2.id).emit('game_start', {
      symbol: p2.symbol,
      myName: p2.name,
      opponentName: p1.name,
      board: room.board,
      current: room.current,
      scores
    });
  });

  socket.on('rejoin_room', ({ code, playerName }) => {
    if (!code || typeof code !== 'string' || !playerName) return;

    const upperCode = code.trim().toUpperCase();
    const room = rooms[upperCode];
    if (!room) return socket.emit('error', { message: 'Room expired.' });

    const player = room.players.find(p => p.name === playerName);
    if (!player) return;

    if (room.disconnectTimers[playerName]) {
      clearTimeout(room.disconnectTimers[playerName]);
      delete room.disconnectTimers[playerName];
    }

    const oldId = player.id;
    player.id = socket.id;
    room.scores[socket.id] = room.scores[oldId] || 0;
    if (oldId !== socket.id) delete room.scores[oldId];

    socket.join(upperCode);
    socket.roomCode = upperCode;

    const opp = room.players.find(p => p.id !== socket.id);

    socket.emit('game_rejoined', {
      symbol: player.symbol,
      myName: player.name,
      opponentName: opp ? opp.name : null,
      board: room.board,
      current: room.current,
      scores: getFormattedScores(room),
      gameOver: room.gameOver
    });

    socket.to(upperCode).emit('opponent_reconnected');
  });

  socket.on('make_move', ({ index }) => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || room.gameOver || room.players.length < 2) return;
    if (!Number.isInteger(index) || index < 0 || index > 8) return;

    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.symbol !== room.current) return;
    if (room.board[index]) return;

    room.board[index] = room.current;
    const result = checkWin(room.board);

    if (result) {
      room.gameOver = true;
      room.lastWinner = result.winner;

      const winnerPlayer = room.players.find(p => p.symbol === result.winner);
      const loserPlayer = room.players.find(p => p.symbol !== result.winner);
      if (winnerPlayer) {
        room.scores[winnerPlayer.id] = (room.scores[winnerPlayer.id] || 0) + 1;
      }

      const p1 = room.players[0];
      const p2 = room.players[1];
      updateMatchRecord(room.matchId, room.scores[p1.id] || 0, room.scores[p2.id] || 0, winnerPlayer ? winnerPlayer.name : null);
      if (winnerPlayer) upsertPlayer(winnerPlayer.name, { incrementGames: true, incrementWins: true });
      if (loserPlayer) upsertPlayer(loserPlayer.name, { incrementGames: true });

      io.to(code).emit('game_over', {
        type: 'win',
        winner: result.winner,
        line: result.line,
        board: room.board,
        scores: getFormattedScores(room)
      });
    } else if (room.board.every(v => v)) {
      room.gameOver = true;
      room.lastWinner = null;

      const p1 = room.players[0];
      const p2 = room.players[1];
      updateMatchRecord(room.matchId, room.scores[p1.id] || 0, room.scores[p2.id] || 0, 'Draw');
      upsertPlayer(p1.name, { incrementGames: true });
      upsertPlayer(p2.name, { incrementGames: true });

      io.to(code).emit('game_over', {
        type: 'draw',
        board: room.board,
        scores: getFormattedScores(room)
      });
    } else {
      room.current = room.current === 'X' ? 'O' : 'X';
      io.to(code).emit('game_update', {
        board: room.board,
        current: room.current,
        scores: getFormattedScores(room)
      });
    }
  });

  socket.on('request_rematch', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.gameOver || room.players.length < 2) return;

    const p1 = room.players[0];
    const p2 = room.players[1];

    if (room.lastWinner) {
      const winner = room.players.find(p => p.symbol === room.lastWinner);
      const loser = room.players.find(p => p.symbol !== room.lastWinner);
      winner.symbol = 'X';
      loser.symbol = 'O';
    } else {
      const p1Prev = p1.symbol;
      p1.symbol = p2.symbol;
      p2.symbol = p1Prev;
    }

    room.board = Array(9).fill(null);
    room.current = 'X';
    room.gameOver = false;
    room.lastWinner = null;

    const scores = getFormattedScores(room);

    room.players.forEach(p => {
      const opp = room.players.find(other => other.id !== p.id);
      io.to(p.id).emit('game_reset', {
        symbol: p.symbol,
        myName: p.name,
        opponentName: opp.name,
        board: room.board,
        current: room.current,
        scores
      });
    });
  });

  socket.on('send_message', ({ message }) => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !message || typeof message !== 'string') return;

    const trimmed = message.trim().slice(0, 300);
    if (!trimmed) return;

    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;

    io.to(code).emit('receive_message', {
      senderId: socket.id,
      sender: player.name,
      symbol: player.symbol,
      text: trimmed,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
  });

  socket.on('leave_room', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room) return;

    Object.values(room.disconnectTimers).forEach(clearTimeout);
    socket.to(code).emit('opponent_left');
    delete rooms[code];
    socket.leave(code);
    socket.roomCode = null;
  });

  socket.on('disconnect', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room) return;

    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;

    socket.to(code).emit('opponent_reconnecting');

    room.disconnectTimers[player.name] = setTimeout(() => {
      io.to(code).emit('opponent_left');
      delete rooms[code];
    }, 30000);
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
