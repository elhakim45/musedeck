'use strict';
/*
 * Autentikasi pemilik Hub: POST /auth/login menukar OWNER_TOKEN (rahasia di
 * env server, tidak pernah dikirim ke siapa pun selain pemilik) dengan JWT
 * HS256 berumur 7 hari. Semua endpoint lain (kecuali /health dan callback
 * OAuth) mewajibkan header Authorization: Bearer <JWT>.
 */
const crypto = require('crypto');
const { config } = require('./config');
const db = require('./db');

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signJwt(payload, ttlSeconds) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + (ttlSeconds || 7 * 24 * 3600) };
  const data = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(body));
  const sig = crypto.createHmac('sha256', config.jwtSecret).update(data).digest();
  return data + '.' + b64url(sig);
}
function verifyJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const data = parts[0] + '.' + parts[1];
  const expected = crypto.createHmac('sha256', config.jwtSecret).update(data).digest();
  let given;
  try { given = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64'); } catch (e) { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch (e) { return null; }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}
function tokenMatches(candidate, secret) {
  const a = Buffer.from(String(candidate || ''));
  const b = Buffer.from(String(secret || ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

/* Satu pemilik = satu Hub (PRD Bab 10): buat Hub saat pertama kali dibutuhkan. */
let cachedHubId = null;
async function getOrCreateHub() {
  if (cachedHubId) {
    const row = await db.one('SELECT * FROM hubs WHERE id = $1', [cachedHubId]);
    if (row) return row;
  }
  let hub = await db.one('SELECT * FROM hubs ORDER BY created_at ASC LIMIT 1');
  if (!hub) {
    const id = crypto.randomUUID();
    await db.q('INSERT INTO hubs(id, owner_id, name) VALUES ($1,$2,$3)', [id, config.ownerId, 'Hub MuseDeck']);
    hub = await db.one('SELECT * FROM hubs WHERE id = $1', [id]);
  }
  cachedHubId = hub.id;
  return hub;
}

function requireAuth(req, res, next) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers['authorization'] || '');
  const payload = m && verifyJwt(m[1]);
  if (!payload) {
    return res.json(401, { error: 'UNAUTHORIZED', message: 'Login dulu lewat POST /auth/login.' });
  }
  req.auth = payload;
  return next();
}

module.exports = { signJwt, verifyJwt, tokenMatches, getOrCreateHub, requireAuth };
