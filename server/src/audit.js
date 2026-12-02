'use strict';
/* Audit log append-only (PRD Bab 8.3 & 10): hanya INSERT dari kode ini;
 * tidak ada endpoint ubah/hapus. Parameter selalu diredaksi sebelum dicatat. */
const crypto = require('crypto');
const db = require('./db');

const SENSITIVE = /token|secret|password|authorization|cookie|code/i;

function redact(value, depth) {
  if (depth > 4) return '[dalam]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, (depth || 0) + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE.test(k) ? '[diredaksi]' : redact(v, (depth || 0) + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return value.slice(0, 500) + '…';
  return value;
}

async function audit({ hubId, slotId, connectorId, action, status, durationMs, correlationId, params }) {
  try {
    await db.q(
      `INSERT INTO audit_logs(id, hub_id, slot_id, connector_id, action, status, duration_ms, correlation_id, params_redacted)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [crypto.randomUUID(), hubId || null, slotId || null, connectorId || null,
       action, status, durationMs || null, correlationId || null,
       JSON.stringify(redact(params || {}))]);
  } catch (e) {
    console.error('[audit] gagal menulis:', e.message);
  }
}

module.exports = { audit, redact };
