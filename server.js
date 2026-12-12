const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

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
  socket.on('create_room', ({ playerName }) => {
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
      disconnectTimers: {}
    };

    socket.join(code);
    socket.roomCode = code;
    socket.emit('room_created', { code, playerName: cleanName });
  });

  socket.on('join_room', ({ code, playerName }) => {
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

    // Cancel pending room deletion
    if (room.disconnectTimers[playerName]) {
      clearTimeout(room.disconnectTimers[playerName]);
      delete room.disconnectTimers[playerName];
    }

    // Migrate score to the new socket ID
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
      if (winnerPlayer) {
        room.scores[winnerPlayer.id] = (room.scores[winnerPlayer.id] || 0) + 1;
      }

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

    // Give the player 30 seconds to return before closing the room
    room.disconnectTimers[player.name] = setTimeout(() => {
      io.to(code).emit('opponent_left');
      delete rooms[code];
    }, 30000);
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
