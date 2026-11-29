const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const rooms = {};

io.on('connection', (socket) => {
  socket.on('createRoom', (playerData) => {
    const roomCode = Math.random().toString(36).substring(2, 7).toUpperCase();
    rooms[roomCode] = { players: {} };
    socket.join(roomCode);
    socket.roomCode = roomCode;
    rooms[roomCode].players[socket.id] = { id: socket.id, ...playerData };
    socket.emit('roomCreated', { roomCode, players: rooms[roomCode].players });
  });

  socket.on('joinRoom', ({ roomCode, playerData }) => {
    const code = (roomCode || '').toUpperCase().trim();
    const room = rooms[code];
    if (!room) {
      socket.emit('roomError', 'Sala nao encontrada!');
      return;
    }
    if (Object.keys(room.players).length >= 4) {
      socket.emit('roomError', 'Sala cheia (maximo 4 jogadores)!');
      return;
    }
    socket.join(code);
    socket.roomCode = code;
    room.players[socket.id] = { id: socket.id, ...playerData };
    socket.emit('roomJoined', { roomCode: code, players: room.players });
    socket.to(code).emit('playerJoined', room.players[socket.id]);
  });

  socket.on('playerMove', (data) => {
    const code = socket.roomCode;
    if (code && rooms[code] && rooms[code].players[socket.id]) {
      Object.assign(rooms[code].players[socket.id], data);
      socket.to(code).emit('playerMoved', { id: socket.id, ...data });
    }
  });

  socket.on('playerShoot', (bulletData) => {
    const code = socket.roomCode;
    if (code && rooms[code]) {
      socket.to(code).emit('playerShot', { id: socket.id, ...bulletData });
    }
  });

  socket.on('disconnect', () => {
    const code = socket.roomCode;
    if (code && rooms[code]) {
      delete rooms[code].players[socket.id];
      io.to(code).emit('playerLeft', socket.id);
      if (Object.keys(rooms[code].players).length === 0) {
        delete rooms[code];
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log('Servidor Zombie Zero rodando na porta ' + PORT);
});
