'use strict';
/*
 * Connector Broker — satu-satunya pintu eksekusi konektor (PRD Bab 8).
 * Alur 8.3: izin diperiksa → deny: tolak+audit → require_approval: buat item
 * Pusat Persetujuan (kedaluwarsa 15 menit) → token diambil dari vault
 * (dekripsi di memori saja) → API penyedia dipanggil → hasil diredaksi →
 * audit ditulis → hasil dikembalikan TANPA token.
 *
 * Eksekusi penyedia yang nyata di Tahap 2: gmail read/send, github read.
 * Aksi lain membalas status "dry_run" secara jujur (belum diimplementasikan).
 */
const crypto = require('crypto');
const db = require('./db');
const vault = require('./vault');
const oauth = require('./oauth');
const { getProvider } = require('./registry');
const { audit, redact } = require('./audit');

async function findConnector(hubId, ref) {
  if (!ref) return null;
  let row = null;
  // Hanya cari berdasarkan id bila ref memang berbentuk UUID; selain itu
  // perlakukan sebagai nama provider (Postgres menolak cast teks→uuid).
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(ref)) {
    row = await db.one('SELECT * FROM connectors WHERE hub_id=$1 AND id=$2', [hubId, ref]);
  }
  if (!row) row = await db.one('SELECT * FROM connectors WHERE hub_id=$1 AND provider=$2 ORDER BY created_at ASC LIMIT 1', [hubId, ref]);
  return row;
}

async function getPolicy(connectorId, slotId, action) {
  const row = await db.one(
    'SELECT * FROM connector_permissions WHERE connector_id=$1 AND slot_id=$2 AND action=$3',
    [connectorId, slotId, action]);
  return row || { policy: 'deny', limit_value: null }; // bawaan: deny-all (PRD 8.1 langkah 2)
}

async function countTodaySuccess(connectorId, action) {
  const rows = await db.q(
    `SELECT count(*)::int AS n FROM audit_logs
     WHERE connector_id=$1 AND action=$2 AND status='success' AND created_at >= date_trunc('day', now())`,
    [connectorId, 'broker:' + action]);
  return rows[0] ? rows[0].n : 0;
}

/* --- Panggilan penyedia nyata (token hanya di memori fungsi ini) --- */
async function callProvider(connector, action, params, accessToken) {
  const p = params || {};
  if (connector.provider === 'gmail' && action === 'read') {
    const max = Math.min(parseInt(p.maxResults || '5', 10) || 5, 20);
    const listRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=' + max, {
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    if (!listRes.ok) throw new Error('Gmail API ' + listRes.status);
    const list = await listRes.json();
    const items = [];
    for (const m of (list.messages || [])) {
      const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/' + m.id + '?format=metadata&metadataHeaders=Subject&metadataHeaders=From', {
        headers: { Authorization: 'Bearer ' + accessToken },
      });
      if (!r.ok) continue;
      const msg = await r.json();
      const headers = {};
      for (const h of (msg.payload && msg.payload.headers) || []) headers[h.name.toLowerCase()] = h.value;
      items.push({ subject: headers.subject || '(tanpa subjek)', from: headers.from || '?', snippet: (msg.snippet || '').slice(0, 160) });
    }
    return { messages: items, total: list.resultSizeEstimate || items.length };
  }
  if (connector.provider === 'gmail' && action === 'send') {
    if (!p.to || !p.subject || !p.body) throw new Error('Parameter kirim email tidak lengkap: to, subject, body wajib ada.');
    const raw = Buffer.from('To: ' + p.to + '\r\nSubject: ' + p.subject + '\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' + p.body)
      .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
    });
    if (!r.ok) throw new Error('Gmail API ' + r.status);
    const out = await r.json();
    return { sent: true, message_id: out.id };
  }
  if (connector.provider === 'github' && action === 'read') {
    const headers = { Authorization: 'Bearer ' + accessToken, 'User-Agent': 'MuseDeck-Hub', Accept: 'application/vnd.github+json' };
    const userRes = await fetch('https://api.github.com/user', { headers });
    if (!userRes.ok) throw new Error('GitHub API ' + userRes.status);
    const user = await userRes.json();
    let repos = [];
    const repoRes = await fetch('https://api.github.com/user/repos?per_page=5&sort=updated', { headers });
    if (repoRes.ok) {
      const list = await repoRes.json();
      repos = list.map((r) => ({ name: r.full_name, private: r.private, updated_at: r.updated_at }));
    }
    return { login: user.login, name: user.name, public_repos: user.public_repos, recent_repos: repos };
  }
  return null; // belum diimplementasikan → dry_run
}

async function execute({ hubId, slotId, connectorRef, action, params, correlationId, approvedByApproval }) {
  const started = Date.now();
  const done = async (result) => {
    await audit({
      hubId, slotId, connectorId: result._connectorId || null,
      action: 'broker:' + action, status: result._auditStatus || 'info',
      durationMs: Date.now() - started, correlationId, params,
    });
    delete result._connectorId; delete result._auditStatus;
    return result;
  };

  const connector = await findConnector(hubId, connectorRef);
  if (!connector) return done({ status: 'not_found', message: 'Konektor belum terpasang di Hub ini.', _auditStatus: 'error' });
  const provider = getProvider(connector.provider);
  const knownAction = provider && provider.actions.some((a) => a.id === action);
  if (!knownAction) return done({ status: 'unknown_action', message: 'Aksi tidak dikenal untuk konektor ini.', _connectorId: connector.id, _auditStatus: 'error' });

  const policy = await getPolicy(connector.id, slotId, action);
  if (policy.policy === 'deny') {
    return done({ status: 'denied', message: 'Izin slot untuk aksi ini: deny (bawaan deny-all). Atur di matriks izin.', _connectorId: connector.id, _auditStatus: 'denied' });
  }
  if (policy.policy === 'require_approval' && !approvedByApproval) {
    const approvalId = crypto.randomUUID();
    const expires = new Date(Date.now() + 15 * 60 * 1000);
    await db.q(
      `INSERT INTO approvals(id, hub_id, slot_id, connector_id, action, params_redacted, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,'pending',$7)`,
      [approvalId, hubId, slotId, connector.id, connector.provider + ':' + action,
       JSON.stringify(redact(params || {})), expires]);
    return done({ status: 'approval_required', approval_id: approvalId, expires_at: expires, _connectorId: connector.id, _auditStatus: 'info' });
  }
  if (policy.policy === 'allow_with_limit' && policy.limit_value != null) {
    const used = await countTodaySuccess(connector.id, action);
    if (used >= policy.limit_value) {
      return done({ status: 'limit_reached', message: 'Batas harian aksi ini tercapai (' + policy.limit_value + ').', _connectorId: connector.id, _auditStatus: 'denied' });
    }
  }
  if (connector.status !== 'connected') {
    return done({ status: 'not_connected', message: 'Konektor belum terhubung (OAuth belum selesai).', _connectorId: connector.id, _auditStatus: 'error' });
  }
  const accessToken = await vault.getValidAccessToken(connector, oauth);
  if (!accessToken) {
    return done({ status: 'not_connected', message: 'Token konektor tidak ditemukan di vault.', _connectorId: connector.id, _auditStatus: 'error' });
  }
  try {
    const result = await callProvider(connector, action, params, accessToken);
    if (result === null) {
      return done({ status: 'dry_run', message: 'Eksekusi penyedia untuk aksi ini belum diimplementasikan di Tahap 2 (izin & vault lolos pemeriksaan).', _connectorId: connector.id, _auditStatus: 'info' });
    }
    return done({ status: 'success', result: redact(result), _connectorId: connector.id, _auditStatus: 'success' });
  } catch (e) {
    return done({ status: 'error', message: e.message, _connectorId: connector.id, _auditStatus: 'error' });
  }
}

/* Jalankan ulang eksekusi dari item persetujuan yang disetujui pemilik. */
async function executeFromApproval(approval) {
  const [providerId, action] = String(approval.action).split(':');
  return execute({
    hubId: approval.hub_id, slotId: approval.slot_id,
    connectorRef: approval.connector_id || providerId,
    action, params: approval.params_redacted || {},
    correlationId: null, approvedByApproval: true,
  });
}

module.exports = { execute, executeFromApproval, findConnector, getPolicy };
