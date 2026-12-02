'use strict';
/*
 * Kerangka HTTP mini di atas node:http (tanpa dependensi framework):
 * routing :param, body JSON, CORS untuk WebView aplikasi, X-Correlation-Id
 * (PRD Bab 11), rate limit sederhana per IP, dan helper SSE untuk streaming.
 */
const http = require('http');
const crypto = require('crypto');

const routes = [];
function route(method, pattern, ...handlers) {
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, pattern, rx, keys, handlers });
}

function decorate(req, res) {
  req.correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();
  req.params = {};
  req.query = {};
  res.json = (status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Correlation-Id': req.correlationId,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Correlation-Id, X-Broker-Token',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    });
    res.end(body);
  };
  res.sseStart = () => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Correlation-Id': req.correlationId,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Correlation-Id',
    });
  };
  res.sse = (event, data) => {
    res.write('event: ' + event + '\n' + 'data: ' + JSON.stringify(data) + '\n\n');
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON_INVALID')); }
    });
    req.on('error', reject);
  });
}

/* Rate limit: jendela geser sederhana per IP (API Gateway, PRD Bab 7.1). */
const hits = new Map();
function rateLimited(req, limit, windowMs) {
  const key = (req.socket.remoteAddress || '?') + '|' + req.url.split('?')[0];
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > limit;
}

async function handle(req, res) {
  decorate(req, res);
  if (req.method === 'OPTIONS') { res.json(204, {}); return; }
  const url = new URL(req.url, 'http://internal');
  req.path = url.pathname;
  req.query = Object.fromEntries(url.searchParams.entries());
  if (rateLimited(req, req.path === '/auth/login' ? 30 : 600, 60000)) {
    return res.json(429, { error: 'RATE_LIMITED', message: 'Terlalu banyak permintaan; coba lagi sebentar.' });
  }
  const match = routes.find((r) => r.method === req.method && r.rx.test(req.path));
  if (!match) return res.json(404, { error: 'NOT_FOUND', path: req.path });
  match.rx.exec(req.path).slice(1).forEach((v, i) => { req.params[match.keys[i]] = decodeURIComponent(v); });
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    try { req.body = await readBody(req); }
    catch (e) { return res.json(400, { error: e.message }); }
  }
  let idx = 0;
  const next = async () => {
    const h = match.handlers[idx++];
    if (!h) return;
    await h(req, res, next);
  };
  try { await next(); }
  catch (e) {
    console.error('[server] error', req.method, req.path, e);
    if (!res.headersSent) {
      if (/uuid/i.test(e.message || '')) return res.json(400, { error: 'INVALID_ID', message: 'Format ID tidak valid.' });
      res.json(500, { error: 'INTERNAL', message: e.message });
    } else res.end();
  }
}

function createServer() {
  return http.createServer((req, res) => { handle(req, res); });
}

module.exports = { route, createServer };
