'use strict';
/*
 * Rute konektor: katalog registry + instance Hub, alur OAuth (PRD 11.1:
 * POST /connectors, POST /connectors/:id/oauth/start; plus pintasan browser
 * GET /connect/:provider dan callback GET /oauth/callback/:provider),
 * matriks izin, eksekusi Broker internal, Pusat Persetujuan, webhook WhatsApp.
 * Token TIDAK pernah muncul di respons mana pun.
 */
const crypto = require('crypto');
const { route } = require('../server');
const { config } = require('../config');
const db = require('../db');
const auth = require('../auth');
const vault = require('../vault');
const oauth = require('../oauth');
const broker = require('../broker');
const { PROVIDERS, getProvider } = require('../registry');
const { audit } = require('../audit');

function publicConnector(c) {
  return {
    id: c.id, provider: c.provider, account_label: c.account_label,
    scopes: c.scopes, status: c.status, icon_source: c.icon_source,
    icon_variants: c.icon_variants, icon_verified_at: c.icon_verified_at,
    created_at: c.created_at, updated_at: c.updated_at,
    // sengaja tanpa token apa pun
  };
}

async function getOrCreateInstance(hubId, provider) {
  let row = await db.one('SELECT * FROM connectors WHERE hub_id=$1 AND provider=$2 ORDER BY created_at ASC LIMIT 1', [hubId, provider.id]);
  if (!row) {
    const id = crypto.randomUUID();
    await db.q(
      'INSERT INTO connectors(id, hub_id, provider, scopes, status, icon_source, icon_variants, icon_verified_at) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,now())',
      [id, hubId, provider.id, JSON.stringify(provider.scopes), 'disconnected', provider.icon_source,
       JSON.stringify({ default: provider.icon_url })]);
    row = await db.one('SELECT * FROM connectors WHERE id=$1', [id]);
  }
  return row;
}

function register() {
  /* Katalog registry (terbuka) digabung status pemasangan di Hub ini. */
  route('GET', '/connectors', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const installed = await db.q('SELECT * FROM connectors WHERE hub_id=$1', [hub.id]);
    const byProvider = {};
    for (const c of installed) byProvider[c.provider] = c;
    res.json(200, {
      connectors: PROVIDERS.map((p) => ({
        provider: p.id, name: p.name, description: p.description,
        oauth: p.oauth, oauth_implemented: p.oauth_implemented,
        actions: p.actions, icon_url: p.icon_url, icon_source: p.icon_source,
        instance: byProvider[p.id] ? publicConnector(byProvider[p.id]) : null,
      })),
    });
  });

  /* Pasang instance konektor (tanpa token; OAuth langkah berikutnya). */
  route('POST', '/connectors', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const provider = getProvider((req.body || {}).provider);
    if (!provider) return res.json(400, { error: 'UNKNOWN_PROVIDER', message: 'Provider tidak ada di registry.' });
    const row = await getOrCreateInstance(hub.id, provider);
    res.json(201, { connector: publicConnector(row) });
  });

  /* Mulai OAuth (PRD): balas URL otorisasi penyedia. */
  route('POST', '/connectors/:id/oauth/start', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const conn = await db.one('SELECT * FROM connectors WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!conn) return res.json(404, { error: 'CONNECTOR_NOT_FOUND' });
    const provider = getProvider(conn.provider);
    if (!provider.oauth_implemented) {
      return res.json(501, { error: 'OAUTH_NOT_IMPLEMENTED', message: 'OAuth untuk ' + provider.name + ' belum diimplementasikan di Tahap 2. Pola menambahnya ada di README.' });
    }
    if (!oauth.oauthConfigured(provider)) {
      return res.json(503, { error: 'OAUTH_NOT_CONFIGURED', message: 'Kredensial OAuth ' + provider.name + ' belum di-set di env server (CLIENT_ID/CLIENT_SECRET). Lihat README.' });
    }
    const state = oauth.createState(conn.id, hub.id, provider.id);
    res.json(200, { url: oauth.buildAuthUrl(provider, state), expires_in: 600 });
  });

  /* Pintasan browser: /connect/:provider → buat instance bila perlu → redirect. */
  route('GET', '/connect/:provider', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const provider = getProvider(req.params.provider);
    if (!provider) return res.json(400, { error: 'UNKNOWN_PROVIDER' });
    if (!provider.oauth_implemented) {
      return res.json(501, { error: 'OAUTH_NOT_IMPLEMENTED', message: 'OAuth untuk ' + provider.name + ' belum diimplementasikan di Tahap 2.' });
    }
    if (!oauth.oauthConfigured(provider)) {
      return res.json(503, { error: 'OAUTH_NOT_CONFIGURED', message: 'Kredensial OAuth ' + provider.name + ' belum di-set di env server.' });
    }
    const conn = await getOrCreateInstance(hub.id, provider);
    const state = oauth.createState(conn.id, hub.id, provider.id);
    res.writeHead(302, { Location: oauth.buildAuthUrl(provider, state) });
    res.end();
  });

  /* Callback penyedia (publik; divalidasi state sekali pakai). */
  route('GET', '/oauth/callback/:provider', async (req, res) => {
    const provider = getProvider(req.params.provider);
    const { code, state, error } = req.query;
    const html = (title, body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>' + title + '</title>' +
        '<body style="font-family:system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem">' +
        '<h2>' + title + '</h2><p>' + body + '</p><p>Tutup halaman ini dan kembali ke aplikasi MuseDeck.</p></body>');
    };
    if (!provider) return html('Gagal', 'Provider tidak dikenal.');
    if (error) return html('Koneksi dibatalkan', 'Penyedia membalas: ' + String(error).slice(0, 120));
    const s = state && oauth.consumeState(state);
    if (!s || s.providerId !== provider.id || !code) {
      return html('Gagal', 'State OAuth tidak valid atau kedaluwarsa. Ulangi dari aplikasi.');
    }
    try {
      const result = await oauth.exchangeCode(provider, code);
      await vault.storeTokens(s.connectorId, result.tokens, result.expiresAt);
      await db.q(
        "UPDATE connectors SET status='connected', account_label=$2, scopes=$3::jsonb, updated_at=now() WHERE id=$1",
        [s.connectorId, result.accountLabel, JSON.stringify(result.scopes.length ? result.scopes : provider.scopes)]);
      await audit({ hubId: s.hubId, connectorId: s.connectorId, action: 'connector:connect', status: 'success', correlationId: req.correlationId, params: { provider: provider.id, account: result.accountLabel } });
      html('Terhubung ✓', provider.name + ' (' + (result.accountLabel || 'akun') + ') sekarang terhubung ke Hub. Token tersimpan terenkripsi di vault server dan tidak pernah dikirim ke aplikasi.');
    } catch (e) {
      await db.q("UPDATE connectors SET status='error', updated_at=now() WHERE id=$1", [s.connectorId]);
      await audit({ hubId: s.hubId, connectorId: s.connectorId, action: 'connector:connect', status: 'error', correlationId: req.correlationId, params: { provider: provider.id, error: e.message } });
      html('Gagal menghubungkan', e.message);
    }
  });

  /* Cabut konektor: token dihapus dari vault, semua slot kehilangan akses (PRD 8.1 langkah 4). */
  route('DELETE', '/connectors/:id', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const conn = await db.one('SELECT * FROM connectors WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!conn) return res.json(404, { error: 'CONNECTOR_NOT_FOUND' });
    await vault.deleteTokens(conn.id);
    await db.q("UPDATE connectors SET status='disconnected', account_label=NULL, updated_at=now() WHERE id=$1", [conn.id]);
    await audit({ hubId: hub.id, connectorId: conn.id, action: 'connector:disconnect', status: 'success', correlationId: req.correlationId, params: { provider: conn.provider } });
    res.json(200, { disconnected: true });
  });

  /* Matriks izin per slot per aksi — satu transaksi (PRD 11.1). */
  route('GET', '/connectors/:id/permissions', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const conn = await db.one('SELECT * FROM connectors WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!conn) return res.json(404, { error: 'CONNECTOR_NOT_FOUND' });
    const rows = await db.q('SELECT * FROM connector_permissions WHERE connector_id=$1', [conn.id]);
    res.json(200, { permissions: rows });
  });
  route('PUT', '/connectors/:id/permissions', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const conn = await db.one('SELECT * FROM connectors WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!conn) return res.json(404, { error: 'CONNECTOR_NOT_FOUND' });
    const list = (req.body && req.body.permissions) || [];
    const valid = ['deny', 'allow', 'require_approval', 'allow_with_limit'];
    for (const p of list) {
      if (!p.slot_id || !p.action || !valid.includes(p.policy)) {
        return res.json(400, { error: 'INVALID_PERMISSION', message: 'Setiap izin butuh slot_id, action, policy (deny/allow/require_approval/allow_with_limit).' });
      }
    }
    await db.tx(async (client) => {
      for (const p of list) {
        const existing = await client.query(
          'SELECT id FROM connector_permissions WHERE connector_id=$1 AND slot_id=$2 AND action=$3',
          [conn.id, p.slot_id, p.action]);
        if (existing.rows[0]) {
          await client.query('UPDATE connector_permissions SET policy=$2, limit_value=$3 WHERE id=$1',
            [existing.rows[0].id, p.policy, p.limit_value ?? null]);
        } else {
          await client.query(
            'INSERT INTO connector_permissions(id, connector_id, slot_id, action, policy, limit_value) VALUES ($1,$2,$3,$4,$5,$6)',
            [crypto.randomUUID(), conn.id, p.slot_id, p.action, p.policy, p.limit_value ?? null]);
        }
      }
    });
    await audit({ hubId: hub.id, connectorId: conn.id, action: 'connector:permissions', status: 'success', correlationId: req.correlationId, params: { count: list.length } });
    const rows = await db.q('SELECT * FROM connector_permissions WHERE connector_id=$1', [conn.id]);
    res.json(200, { permissions: rows });
  });

  /*
   * Eksekusi Broker — INTERNAL service-to-service (PRD 11.1: tidak terekspos
   * ke klien). Aktif hanya bila BROKER_INTERNAL_TOKEN di-set; panggil dengan
   * header X-Broker-Token. Alur chat memakai fungsi yang sama in-process.
   */
  route('POST', '/broker/execute', async (req, res) => {
    if (!config.brokerInternalToken) return res.json(404, { error: 'NOT_FOUND' });
    if (!auth.tokenMatches(req.headers['x-broker-token'] || '', config.brokerInternalToken)) {
      return res.json(403, { error: 'FORBIDDEN', message: 'Token internal Broker salah.' });
    }
    const hub = await auth.getOrCreateHub();
    const b = req.body || {};
    if (!b.slot_id || !b.action || !(b.connector_id || b.provider)) {
      return res.json(400, { error: 'INVALID_REQUEST', message: 'Butuh slot_id, action, dan connector_id/provider.' });
    }
    const result = await broker.execute({
      hubId: hub.id, slotId: b.slot_id, connectorRef: b.connector_id || b.provider,
      action: b.action, params: b.params || {}, correlationId: req.correlationId,
    });
    res.json(200, result);
  });

  /* --- Pusat Persetujuan (PRD 11.1) --- */
  route('GET', '/approvals', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    // Kedaluwarsakan item pending yang lewat waktunya.
    await db.q("UPDATE approvals SET status='expired' WHERE hub_id=$1 AND status='pending' AND expires_at IS NOT NULL AND expires_at < now()", [hub.id]);
    let sql = 'SELECT * FROM approvals WHERE hub_id=$1';
    const params = [hub.id];
    if (req.query.status) { params.push(req.query.status); sql += ' AND status=$' + params.length; }
    sql += ' ORDER BY created_at DESC LIMIT 200';
    res.json(200, { approvals: await db.q(sql, params) });
  });
  route('POST', '/approvals/:id/decide', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const item = await db.one('SELECT * FROM approvals WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!item) return res.json(404, { error: 'APPROVAL_NOT_FOUND' });
    if (item.status !== 'pending') return res.json(409, { error: 'ALREADY_DECIDED', status: item.status });
    if (item.expires_at && new Date(item.expires_at) < new Date()) {
      await db.q("UPDATE approvals SET status='expired' WHERE id=$1", [item.id]);
      return res.json(409, { error: 'APPROVAL_EXPIRED' });
    }
    const decision = (req.body || {}).decision;
    if (!['approved', 'rejected'].includes(decision)) {
      return res.json(400, { error: 'INVALID_DECISION', message: 'decision harus "approved" atau "rejected".' });
    }
    await db.q('UPDATE approvals SET status=$2, decided_by=$3, decided_at=now() WHERE id=$1',
      [item.id, decision, config.ownerId]);
    await audit({ hubId: hub.id, slotId: item.slot_id, connectorId: item.connector_id, action: 'approval:decide', status: 'success', correlationId: req.correlationId, params: { approval_id: item.id, decision } });
    let execution = null;
    if (decision === 'approved') {
      const fresh = await db.one('SELECT * FROM approvals WHERE id=$1', [item.id]);
      execution = await broker.executeFromApproval(fresh);
    }
    res.json(200, { approval: await db.one('SELECT * FROM approvals WHERE id=$1', [item.id]), execution });
  });

  /*
   * Webhook WhatsApp (PRD 11.1) — kerangka: verifikasi GET (hub.verify_token
   * = WHATSAPP_VERIFY_TOKEN) dan penerimaan POST yang menyimpan pemetaan
   * nomor→slot. Pengiriman balasan via WhatsApp Business Platform menyusul
   * setelah pemilik mendaftarkan nomor & aplikasi Meta (lihat README).
   */
  route('GET', '/webhooks/whatsapp', async (req, res) => {
    const expected = process.env.WHATSAPP_VERIFY_TOKEN || '';
    if (expected && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === expected) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(req.query['hub.challenge'] || '');
    }
    res.json(403, { error: 'VERIFY_FAILED' });
  });
  route('POST', '/webhooks/whatsapp', async (req, res) => {
    const hub = await auth.getOrCreateHub();
    await audit({ hubId: hub.id, action: 'whatsapp:webhook', status: 'info', correlationId: req.correlationId, params: { received: true } });
    res.json(200, { received: true, note: 'Kerangka webhook Tahap 2: pemetaan & balasan WhatsApp aktif setelah pendaftaran Meta selesai.' });
  });
}

module.exports = { register };
