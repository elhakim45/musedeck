'use strict';
/* Rute Hub: health, login, profil Hub, tema, maskot, kuota, audit (PRD Bab 11). */
const crypto = require('crypto');
const { route } = require('../server');
const { config } = require('../config');
const db = require('../db');
const auth = require('../auth');
const router = require('../router');

function publicSlot(s) {
  if (!s) return s;
  return {
    id: s.id, name: s.name, avatar: s.avatar, color: s.color,
    persona_prompt: s.persona_prompt, memory_mode: s.memory_mode,
    status: s.status, quota_state: s.quota_state, quota_reset_at: s.quota_reset_at,
    position: s.position, voice_lang: s.voice_lang, voice_name: s.voice_name,
    voice_auto_speak: s.voice_auto_speak,
    failover_mode: s.failover_mode, failover_target_id: s.failover_target_id,
    created_at: s.created_at, updated_at: s.updated_at,
  };
}

function register() {
  route('GET', '/health', async (req, res) => {
    let dbOk = false;
    try { await db.q('SELECT 1'); dbOk = true; } catch (e) { dbOk = false; }
    res.json(200, {
      status: dbOk ? 'ok' : 'degraded',
      service: 'musedeck-hub',
      version: config.version,
      stage: 'tahap-2',
      agent_engine: 'dry-run-placeholder', // jujur: bukan Muse sungguhan
      db_mode: db.getMode(),               // postgres | pg-mem-fallback
      db: dbOk ? 'connected' : 'error',
      time: new Date().toISOString(),
    });
  });

  route('POST', '/auth/login', async (req, res) => {
    const token = (req.body && req.body.token) || '';
    if (!auth.tokenMatches(token, config.ownerToken)) {
      return res.json(401, { error: 'INVALID_TOKEN', message: 'Token pemilik salah.' });
    }
    const hub = await auth.getOrCreateHub();
    const jwt = auth.signJwt({ sub: config.ownerId, hub_id: hub.id });
    res.json(200, { token: jwt, hub_id: hub.id, expires_in: 7 * 24 * 3600 });
  });

  route('GET', '/hubs/me', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const slots = await router.activeSlots(hub.id);
    res.json(200, {
      id: hub.id, name: hub.name, owner_id: hub.owner_id,
      default_slot_id: hub.default_slot_id, created_at: hub.created_at,
      active_slots: slots.length,
    });
  });

  /* --- Tema Hub (FR-25..27, PRD 11.1: GET/PUT /hubs/me/theme) --- */
  route('GET', '/hubs/me/theme', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const row = await db.one('SELECT * FROM hub_theme_settings WHERE hub_id=$1', [hub.id]);
    res.json(200, row || { hub_id: hub.id, theme_id: null, mode: 'system', custom_theme_id: null });
  });
  route('PUT', '/hubs/me/theme', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const { theme_id, mode, custom_theme_id } = req.body || {};
    const existing = await db.one('SELECT * FROM hub_theme_settings WHERE hub_id=$1', [hub.id]);
    if (existing) {
      await db.q('UPDATE hub_theme_settings SET theme_id=$2, mode=$3, custom_theme_id=$4, updated_at=now() WHERE hub_id=$1',
        [hub.id, theme_id ?? existing.theme_id, mode || existing.mode, custom_theme_id ?? existing.custom_theme_id]);
    } else {
      await db.q('INSERT INTO hub_theme_settings(id, hub_id, theme_id, mode, custom_theme_id) VALUES ($1,$2,$3,$4,$5)',
        [crypto.randomUUID(), hub.id, theme_id || null, mode || 'system', custom_theme_id || null]);
    }
    res.json(200, await db.one('SELECT * FROM hub_theme_settings WHERE hub_id=$1', [hub.id]));
  });

  /* --- Maskot Hub (FR-31, PRD 11.1: GET/PUT /hubs/me/mascot) --- */
  route('GET', '/hubs/me/mascot', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const row = await db.one('SELECT * FROM hub_mascot_settings WHERE hub_id=$1', [hub.id]);
    res.json(200, row || {
      hub_id: hub.id, selected_robot: 'robot_02', enabled: true, caption_enabled: true,
      tap_enabled: true, drag_enabled: true, float_x: null, float_y: null, reduced_motion: false,
    });
  });
  route('PUT', '/hubs/me/mascot', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const b = req.body || {};
    if (b.selected_robot && !/^robot_0[1-6]$/.test(b.selected_robot)) {
      return res.json(400, { error: 'INVALID_ROBOT', message: 'selected_robot harus robot_01..robot_06.' });
    }
    const existing = await db.one('SELECT * FROM hub_mascot_settings WHERE hub_id=$1', [hub.id]);
    if (existing) {
      await db.q(
        `UPDATE hub_mascot_settings SET selected_robot=$2, enabled=$3, caption_enabled=$4, tap_enabled=$5,
         drag_enabled=$6, float_x=$7, float_y=$8, reduced_motion=$9, updated_at=now() WHERE hub_id=$1`,
        [hub.id,
         b.selected_robot ?? existing.selected_robot, b.enabled ?? existing.enabled,
         b.caption_enabled ?? existing.caption_enabled, b.tap_enabled ?? existing.tap_enabled,
         b.drag_enabled ?? existing.drag_enabled, b.float_x ?? existing.float_x,
         b.float_y ?? existing.float_y, b.reduced_motion ?? existing.reduced_motion]);
    } else {
      await db.q(
        `INSERT INTO hub_mascot_settings(id, hub_id, selected_robot, enabled, caption_enabled, tap_enabled, drag_enabled, float_x, float_y, reduced_motion)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [crypto.randomUUID(), hub.id, b.selected_robot || 'robot_02', b.enabled ?? true,
         b.caption_enabled ?? true, b.tap_enabled ?? true, b.drag_enabled ?? true,
         b.float_x ?? null, b.float_y ?? null, b.reduced_motion ?? false]);
    }
    res.json(200, await db.one('SELECT * FROM hub_mascot_settings WHERE hub_id=$1', [hub.id]));
  });

  /* --- Kuota per slot dengan label sumber (PRD 9.4: Resmi/Tercatat/Estimasi) --- */
  route('GET', '/quota', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const slots = await db.q('SELECT * FROM agent_slots WHERE hub_id=$1 ORDER BY position ASC', [hub.id]);
    res.json(200, {
      slots: slots.map((s) => ({
        slot_id: s.id, name: s.name, status: s.status,
        quota_state: s.quota_state, quota_reset_at: s.quota_reset_at,
        // Slot yang ditandai limited oleh sinyal limit tercatat = "Tercatat";
        // selain itu belum ada sinyal resmi provider di Tahap 2 → "Estimasi".
        source: s.quota_state === 'limited' ? 'Tercatat' : 'Estimasi',
      })),
    });
  });

  /* --- Penelusuran audit (append-only; hanya baca) --- */
  route('GET', '/audit', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 500);
    let sql = 'SELECT * FROM audit_logs WHERE hub_id=$1';
    const params = [hub.id];
    if (req.query.slot_id) { params.push(req.query.slot_id); sql += ' AND slot_id=$' + params.length; }
    if (req.query.connector_id) { params.push(req.query.connector_id); sql += ' AND connector_id=$' + params.length; }
    if (req.query.action) { params.push(req.query.action); sql += ' AND action=$' + params.length; }
    params.push(limit);
    sql += ' ORDER BY created_at DESC LIMIT $' + params.length;
    const rows = await db.q(sql, params);
    res.json(200, { items: rows });
  });
}

module.exports = { register, publicSlot };
