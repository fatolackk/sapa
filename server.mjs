import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dbFile = resolve(process.env.DATA_FILE || resolve(root, 'data', 'sapa.sqlite'));
mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(dbFile);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    invite_hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE
  );
  CREATE INDEX IF NOT EXISTS member_rooms ON members(room_id);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    member_id TEXT NOT NULL REFERENCES members(id),
    client_id TEXT NOT NULL,
    body TEXT NOT NULL,
    time INTEGER NOT NULL,
    UNIQUE(member_id, client_id)
  );
  CREATE INDEX IF NOT EXISTS room_messages ON messages(room_id, id);
`);

const insertRoom = db.prepare('INSERT INTO rooms VALUES (?, ?)');
const getRoom = db.prepare('SELECT invite_hash FROM rooms WHERE id = ?');
const insertMember = db.prepare('INSERT INTO members VALUES (?, ?, ?, ?)');
const getMember = db.prepare('SELECT id, name FROM members WHERE room_id = ? AND token_hash = ?');
const listMembers = db.prepare('SELECT id, name FROM members WHERE room_id = ? ORDER BY rowid');
const insertMessage = db.prepare('INSERT INTO messages(room_id, member_id, client_id, body, time) VALUES (?, ?, ?, ?, ?) ON CONFLICT(member_id, client_id) DO NOTHING');
const recentMessages = db.prepare('SELECT id, member_id AS member, body, time FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 150');
const newerMessages = db.prepare('SELECT id, member_id AS member, body, time FROM messages WHERE room_id = ? AND id > ? ORDER BY id LIMIT 150');

const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']]
].map(([url, [name, type]]) => [url, { type, body: readFileSync(resolve(root, 'public', name)) }]));
const iceServers = JSON.parse(process.env.ICE_SERVERS_JSON || '[{"urls":"stun:stun.l.google.com:19302"}]');
if (!Array.isArray(iceServers)) throw new Error('ICE_SERVERS_JSON harus berupa array.');

const calls = new Map();
const presence = new Map();
const rateLimits = new Map();
const roomIdPattern = /^[A-Za-z0-9_-]{16}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[a-f0-9-]{36}$/i;
const token = (size = 32) => randomBytes(size).toString('base64url');
const hash = (secret) => createHash('sha256').update(secret).digest('hex');

function refuse(status, message) {
  throw Object.assign(new Error(message), { status });
}

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  if ((request.headers['content-type'] || '').split(';')[0] !== 'application/json') {
    refuse(415, 'Format permintaan tidak didukung.');
  }
  let bytes = 0;
  const parts = [];
  for await (const part of request) {
    bytes += part.length;
    if (bytes > 32_768) refuse(413, 'Permintaan terlalu besar.');
    parts.push(part);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { refuse(400, 'Permintaan tidak valid.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) refuse(400, 'Permintaan tidak valid.');
  return data;
}

function cleanName(name) {
  const value = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  if (!value || value.length > 32) refuse(400, 'Nama harus berisi 1–32 karakter.');
  return value;
}

function transaction(work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function makeMember(room, name) {
  const id = randomUUID();
  const secret = token();
  insertMember.run(id, room, name, hash(secret));
  return { id, name, token: secret, room };
}

function allowRequest(key, max, windowMs) {
  const now = Date.now();
  let limit = rateLimits.get(key);
  if (!limit || limit.until < now) {
    limit = { count: 0, until: now + windowMs };
    rateLimits.set(key, limit);
  }
  limit.count++;
  if (limit.count > max) refuse(429, 'Terlalu banyak permintaan. Coba lagi sebentar.');
}

function endCall(call, reason) {
  call.status = 'ended';
  call.reason = reason;
  call.updatedAt = Date.now();
  call.signals = [];
}

function currentCall(room) {
  const call = calls.get(room);
  if (!call || call.status === 'ended') return call;
  const now = Date.now();
  if (call.status === 'ringing' && now - call.updatedAt > 45_000) endCall(call, 'missed');
  if (call.status === 'accepted' && (now - call.acceptedAt > 8 * 60 * 60_000
    || [call.caller, call.callee].some((member) => now - (presence.get(member) || 0) > 40_000))) {
    endCall(call, 'disconnected');
  }
  return call;
}

function publicCall(call) {
  if (!call) return null;
  const { signals, ...state } = call;
  return state;
}

function callAction(room, member, data) {
  const previous = currentCall(room);
  if (data.action === 'start') {
    if (previous && previous.status !== 'ended') refuse(409, 'Sudah ada panggilan di ruang ini.');
    const peer = listMembers.all(room).find((person) => person.id !== member);
    if (!peer) refuse(409, 'Undang teman sebelum memulai panggilan.');
    if (!['voice', 'video'].includes(data.mode) || !['voice', 'music'].includes(data.profile)) {
      refuse(400, 'Mode panggilan tidak valid.');
    }
    const call = {
      id: randomUUID(), caller: member, callee: peer.id, mode: data.mode, profile: data.profile,
      status: 'ringing', updatedAt: Date.now(), signals: []
    };
    calls.set(room, call);
    return publicCall(call);
  }
  if (!previous || previous.id !== data.id) refuse(409, 'Panggilan sudah selesai.');
  if (data.action === 'accept' && member === previous.callee && previous.status === 'ringing') {
    previous.status = 'accepted';
    previous.updatedAt = previous.acceptedAt = Date.now();
  } else if (data.action === 'decline' && member === previous.callee && previous.status === 'ringing') {
    endCall(previous, 'declined');
  } else if (data.action === 'end') {
    if (previous.status !== 'ended') endCall(previous, 'ended');
  } else {
    refuse(409, 'Panggilan sudah berubah. Coba lagi.');
  }
  return publicCall(previous);
}

function addSignal(call, member, data) {
  if (!call || call.id !== data.call || call.status !== 'accepted') refuse(409, 'Panggilan sudah selesai.');
  const { kind, value } = data;
  if (kind === 'offer' || kind === 'answer') {
    const author = kind === 'offer' ? call.caller : call.callee;
    if (member !== author || value?.type !== kind || typeof value.sdp !== 'string' || value.sdp.length > 24_000
      || call.signals.some((signal) => signal.kind === kind)) refuse(400, 'Sinyal panggilan tidak valid.');
  } else if (kind === 'candidate') {
    if (typeof value?.candidate !== 'string' || value.candidate.length > 2_000) refuse(400, 'Kandidat koneksi tidak valid.');
  } else {
    refuse(400, 'Sinyal panggilan tidak valid.');
  }
  if (call.signals.length >= 160) refuse(429, 'Batas sinyal panggilan tercapai.');
  call.signals.push({ seq: call.signals.length + 1, from: member, kind, value });
}

async function handle(request, response) {
  const url = new URL(request.url, 'http://localhost');
  const { pathname } = url;
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  response.setHeader('Permissions-Policy', 'camera=(self), microphone=(self)');
  if (request.method === 'GET' && files.has(pathname)) {
    const file = files.get(pathname);
    response.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-cache' });
    response.end(file.body);
    return;
  }
  if (request.method === 'POST' && request.headers['sec-fetch-site'] === 'cross-site') {
    refuse(403, 'Permintaan dari situs lain ditolak.');
  }
  if (request.method === 'POST' && pathname === '/api/rooms') {
    allowRequest('entry:' + request.socket.remoteAddress, 60, 60_000);
    const data = await readJson(request);
    const name = cleanName(data.name);
    if (data.room !== undefined) {
      if (typeof data.room !== 'string' || !roomIdPattern.test(data.room)
        || typeof data.invite !== 'string' || !secretPattern.test(data.invite)) refuse(404, 'Undangan tidak valid.');
      const session = transaction(() => {
        if (getRoom.get(data.room)?.invite_hash !== hash(data.invite)) refuse(404, 'Undangan tidak valid.');
        if (listMembers.all(data.room).length >= 2) refuse(409, 'Undangan sudah dipakai. Buat ruang baru untuk memulai lagi.');
        return makeMember(data.room, name);
      });
      return json(response, 201, session);
    }
    const room = token(12);
    const invite = token();
    const session = transaction(() => {
      insertRoom.run(room, hash(invite));
      return makeMember(room, name);
    });
    return json(response, 201, { ...session, invite });
  }

  const match = /^\/api\/rooms\/([A-Za-z0-9_-]{16})\/(sync|message|call|signal)$/.exec(pathname);
  if (!match) refuse(404, 'Halaman tidak ditemukan.');
  const [, room, route] = match;
  const secret = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization || '')?.[1];
  const member = secret && getMember.get(room, hash(secret));
  if (!member) refuse(401, 'Akses ruang tidak tersedia.');
  allowRequest('member:' + member.id, 260, 60_000);
  presence.set(member.id, Date.now());

  if (route === 'sync' && request.method === 'GET') {
    const after = Math.max(0, Number.parseInt(url.searchParams.get('after'), 10) || 0);
    const seq = Math.max(0, Number.parseInt(url.searchParams.get('seq'), 10) || 0);
    const call = currentCall(room);
    const members = listMembers.all(room).map((person) => ({
      ...person, online: Date.now() - (presence.get(person.id) || 0) < 16_000
    }));
    const messages = after ? newerMessages.all(room, after) : recentMessages.all(room).reverse();
    const start = call?.id === url.searchParams.get('call') ? seq : 0;
    const signals = call?.signals.filter((item) => item.from !== member.id && item.seq > start) || [];
    return json(response, 200, { members, messages, call: publicCall(call), signals, iceServers });
  }
  if (request.method !== 'POST') refuse(405, 'Metode tidak didukung.');
  const data = await readJson(request);
  if (route === 'message') {
    const body = typeof data.body === 'string' ? data.body.trim() : '';
    if (!body || body.length > 4_000 || typeof data.id !== 'string' || !uuidPattern.test(data.id)) {
      refuse(400, 'Pesan harus berisi 1–4.000 karakter.');
    }
    insertMessage.run(room, member.id, data.id, body, Date.now());
    return json(response, 200, { ok: true });
  }
  if (route === 'call') return json(response, 200, callAction(room, member.id, data));
  if (route === 'signal') {
    addSignal(currentCall(room), member.id, data);
    return json(response, 200, { ok: true });
  }
  refuse(405, 'Metode tidak didukung.');
}

setInterval(() => {
  const now = Date.now();
  for (const [key, limit] of rateLimits) if (limit.until < now) rateLimits.delete(key);
  for (const [key, time] of presence) if (now - time > 120_000) presence.delete(key);
  for (const [room] of calls) {
    const call = currentCall(room);
    if (call.status === 'ended' && now - call.updatedAt > 60_000) calls.delete(room);
  }
}, 20_000).unref();

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, (request, response) => {
  handle(request, response).catch((error) => {
    if (!error.status) console.error(error);
    if (!response.headersSent && !response.destroyed) {
      json(response, error.status || 500, { error: error.status ? error.message : 'Server sedang bermasalah.' });
    }
  });
});
server.listen(port, host, () => console.log(`Sapa siap di http://${host}:${server.address().port}`));
