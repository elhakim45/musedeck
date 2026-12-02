'use strict';
/*
 * Lapisan database.
 * - Bila DATABASE_URL berisi postgres:// → node-postgres (pg) sungguhan
 *   (Supabase / Render Postgres / Railway).
 * - Bila tidak → pg-mem, PostgreSQL dalam-proses untuk UJI LOKAL saja.
 *   Mode fallback ditandai jelas di /health (db_mode: "pg-mem-fallback").
 */
const fs = require('fs');
const path = require('path');

let pool = null;
let mode = 'none';

async function initDb() {
  const url = process.env.DATABASE_URL || '';
  if (/^postgres(ql)?:\/\//.test(url)) {
    const { Pool } = require('pg');
    const isLocal = /@(localhost|127\.0\.0\.1)/.test(url);
    pool = new Pool({
      connectionString: url,
      ssl: isLocal ? false : { rejectUnauthorized: false }, // Supabase mewajibkan SSL
      max: 5,
    });
    mode = 'postgres';
  } else {
    const { newDb } = require('pg-mem');
    const db = newDb();
    const { Pool } = db.adapters.createPg();
    pool = new Pool();
    mode = 'pg-mem-fallback';
    console.warn('[db] DATABASE_URL kosong → memakai pg-mem (uji lokal). Data hilang saat restart.');
  }
  await pool.query('SELECT 1');
  return mode;
}

function getMode() { return mode; }

async function q(text, params) {
  const res = await pool.query(text, params || []);
  return res.rows;
}
async function one(text, params) {
  const rows = await q(text, params);
  return rows[0] || null;
}
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

/* SQL untuk fallback pg-mem: lewati blok [pg-only], vector→text. */
function adaptSql(sql) {
  if (mode !== 'pg-mem-fallback') return sql;
  return sql
    .replace(/-- \[pg-only\][\s\S]*?-- \[\/pg-only\]/g, '')
    .replace(/vector\(\d+\)/gi, 'text');
}

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const dir = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(dir)
    .filter((f) => /^\d+.*\.sql$/.test(f) && !/optional/.test(f))
    .sort();
  for (const file of files) {
    const done = await one('SELECT name FROM schema_migrations WHERE name = $1', [file]);
    if (done) continue;
    const sql = adaptSql(fs.readFileSync(path.join(dir, file), 'utf8'));
    await pool.query(sql);
    await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
    console.log('[db] migrasi diterapkan:', file);
  }
}

module.exports = { initDb, getMode, q, one, tx, migrate };
