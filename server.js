"use strict";
/* Zombie Zero - servidor de salas.
   O servidor cuida das salas, da votação e repassa as mensagens.
   A simulação da partida roda no aparelho do dono da sala. */
const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 4;
const VOTE_MS = Number(process.env.VOTE_MS) || 10000;
const MAPS = ['floresta', 'cidade', 'lab', 'shopping', 'base', 'metro'];

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
/* origin '*' permite que o app Android (outra origem) conecte */
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 256 * 1024 });

const rooms = new Map(); // código -> sala

/* ---------- validação do que vem do cliente ---------- */
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
function cleanProfile(data) {
  const p = data || {};
  const name = text(p.name, 
14).replace(/[^\p{L}\p{N}_ ]/gu, '').trim() || 'Sobrevivente';
  const equip = {};
  for (const slot of ['head', 'face', 'back']) {
    const id = p.equip && p.equip[slot];
    equip[slot] = typeof id === 'string' && /^[a-z_]{3,20}$/.test(id) ? id : null;
  }
  return { name, gender: p.gender === 'f' ? 'f' : 'm', equip, key: text(p.key, 40) };
}
function uniqueName(room, name) {
  let n = name, i = 2;
  while ([...room.players.values()].some(p => p.name.toLowerCase() === n.toLowerCase())) n = `${name.slice(0, 12)} ${i++}`;
  return n;
}
function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  while (rooms.has(code));
  return code;
}
const playerList = room => [...room.players].map(([id, p]) => ({ id, name: p.name, gender: p.gender, equip: p.equip }));
const sendRoom = room => io.to(room.code).emit('room:update', { code: room.code, hostId: room.hostId, players: playerList(room) });

/* ---------- votação ---------- */
function startVote(room) {
  const options = [...MAPS].sort(() => Math.random() - 0.5).slice(0, 3);
  room.state = 'voting';
  room.vote = { options, votes: new Map(), timer: setTimeout(() => finishVote(room), VOTE_MS) };
  io.to(room.code).emit('vote:start', { options, players: playerList(room), hostId: room.hostId, seconds: Math.round(VOTE_MS / 1000) });
}
function sendVotes(room) {
  const votes = [...room.vote.votes].map(([id, map]) => ({ id, name: room.players.get(id).name, map }));
  io.to(room.code).emit('vote:update', votes);
}
function finishVote(room) {
  if (room.state !== 'voting') return;
  clearTimeout(room.vote.timer);
  const count = m => [...room.vote.votes.values()].filter(v => v === m).length;
  const best = Math.max(...room.vote.options.map(count));
  const winners = room.vote.options.filter(m => count(m) === best);
  const map = winners[Math.floor(Math.random() * winners.length)];
  room.state = 'playing';
  io.to(room.code).emit('vote:result', { map });
  room.startTimer = setTimeout(() => {
    if (room.state === 'playing') io.to(room.code).emit('match:start', { map, hostId: room.hostId, players: playerList(room) });
  }, 1500);
}
function toLobby(room) {
  if (room.vote) clearTimeout(room.vote.timer);
  clearTimeout(room.startTimer);
  room.state = 'lobby';
  room.vote = null;
  sendRoom(room);
}

/* ---------- saída de jogadores ---------- */
function leave(socket) {
  const room = rooms.get(socket.data.code);
  socket.data.code = null;
  if (!room || !room.players.has(socket.id)) return;
  room.players.delete(socket.id);
  socket.leave(room.code);
  if (!room.players.size) {
    if (room.vote) 
clearTimeout(room.vote.timer);
    clearTimeout(room.startTimer);
    rooms.delete(room.code);
    return;
  }
  const wasHost = room.hostId === socket.id;
  if (wasHost) room.hostId = room.players.keys().next().value;
  if (room.state !== 'lobby' && wasHost) {
    /* a simulação estava no aparelho do dono: a partida termina */
    io.to(room.code).emit('match:abort', { reason: 'O dono da sala saiu. A partida terminou.' });
    toLobby(room);
  } else if (room.state === 'playing') {
    io.to(room.hostId).emit('peer:left', { id: socket.id });
    sendRoom(room);
  } else {
    if (room.state === 'voting') {
      room.vote.votes.delete(socket.id);
      sendVotes(room);
      if (room.vote.votes.size >= room.players.size) finishVote(room);
    }
    sendRoom(room);
  }
}

io.on('connection', socket => {
  const reply = (ack, data) => { if (typeof ack === 'function') ack(data); };
  const myRoom = () => rooms.get(socket.data.code);
  const iAmHost = room => room && room.hostId === socket.id;

  socket.on('room:create', (profile, ack) => {
    leave(socket);
    const p = cleanProfile(profile);
    const room = { code: newCode(), hostId: socket.id, players: new Map([[socket.id, p]]), banned: new Set(), state: 'lobby', vote: null };
    rooms.set(room.code, room);
    socket.data.code = room.code;
    socket.join(room.code);
    reply(ack, { ok: true, code: room.code });
    sendRoom(room);
  });

  socket.on('room:join', (data, ack) => {
    const code = text(data && data.code, 6).toUpperCase();
    const room = rooms.get(code);
    const p = cleanProfile(data && data.profile);
    if (!room) return reply(ack, { ok: 
false, error: 'Sala não encontrada. Confira o código.' });
    if (socket.data.code === code) return reply(ack, { ok: true, code });
    if (room.banned.has(p.key)) return reply(ack, { ok: false, error: 'Você foi removido desta sala.' });
    if (room.state !== 'lobby') return reply(ack, { ok: false, error: 'A partida desta sala já começou.' });
    if (room.players.size >= MAX_PLAYERS) return reply(ack, { ok: false, error: 'Sala cheia (máximo 4 jogadores).' });
    leave(socket);
    p.name = uniqueName(room, p.name);
    room.players.set(socket.id, p);
    socket.data.code = code;
    socket.join(code);
    reply(ack, { ok: true, code });
    sendRoom(room);
  });

  socket.on('room:leave', () => leave(socket));
  socket.on('disconnect', () => leave(socket));

  socket.on('room:kick', id => {
    const room = myRoom();
    if (!iAmHost(room) || room.state !== 'lobby' || id === socket.id || !room.players.has(id)) return;
    const target = io.sockets.sockets.get(id);
    if (room.players.get(id).key) room.banned.add(room.players.get(id).key);
    room.players.delete(id);
    if (target) { target.data.code = null; target.leave(room.code); target.emit('room:kicked'); }
    sendRoom(room);
  });

  socket.on('room:start', () => {
    const room = myRoom();
    if (iAmHost(room) && room.state === 'lobby') startVote(room);
  });

  socket.on('vote:cast', map => {
    const room = myRoom();
    if (!room || room.state !== 'voting' || !room.vote.options.includes(map)) return;
    room.vote.votes.set(socket.id, map);
    sendVotes(room);
    if (room.vote.votes.size >= room.players.size) finishVote(room);
  });

  /* ---------- partida: repasse ---------- */
  socket.on('game:input', data => { // convidado -> dono
    const room = myRoom();
    if (room && room.state === 'playing' && !iAmHost(room)) io.to(room.hostId).volatile.emit('game:input', { id: socket.id, data });
  });
  socket.on('game:action', data => { // convidado -> dono
    const room = myRoom();
    if (room && room.state === 'playing' && !iAmHost(room)) io.to(room.hostId).emit('game:action', { id: socket.id, data });
  });
  socket.on('game:state', data => { // dono -> convidados
    const room = myRoom();
    if (iAmHost(room) && room.state === 'playing') socket.to(room.co
de).volatile.emit('game:state', data);
  });
  socket.on('game:end', data => { // dono: vitória ou derrota
    const room = myRoom();
    if (!iAmHost(room) || room.state !== 'playing') return;
    socket.to(room.code).emit('game:end', data);
    toLobby(room);
  });
});

server.listen(PORT, () => {
  console.log(`Zombie Zero no ar:  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) console.log(`Na mesma rede Wi-Fi: http://${net.address}:${PORT}`);
    }
  }
});
