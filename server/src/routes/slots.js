'use strict';
/* Rute slot agen: CRUD dengan batas 10 slot AKTIF ditegakkan transaksional
 * (PRD Bab 10.1) + pertahanan kedua trigger database di PostgreSQL. */
const crypto = require('crypto');
const { route } = require('../server');
const db = require('../db');
const auth = require('../auth');
const { audit } = require('../audit');
const { publicSlot } = require('./hub');

const EDITABLE = ['name', 'avatar', 'color', 'persona_prompt', 'memory_mode', 'position',
  'voice_lang', 'voice_name', 'voice_auto_speak', 'failover_mode', 'failover_target_id'];

function register() {
  route('GET', '/hubs/me/slots', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const rows = await db.q('SELECT * FROM agent_slots WHERE hub_id=$1 ORDER BY position ASC, created_at ASC', [hub.id]);
    res.json(200, { slots: rows.map(publicSlot) });
  });

  route('POST', '/hubs/me/slots', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const b = req.body || {};
    if (!b.name) return res.json(400, { error: 'NAME_REQUIRED', message: 'Nama slot wajib diisi.' });
    const result = await db.tx(async (client) => {
      // Kunci baris Hub agar hitungan slot aktif atomik (PRD 10.1).
      await client.query('SELECT id FROM hubs WHERE id=$1 FOR UPDATE', [hub.id]);
      const cnt = await client.query(
        "SELECT count(*)::int AS n FROM agent_slots WHERE hub_id=$1 AND status='active'", [hub.id]);
      if (cnt.rows[0].n >= 10) return { limit: true };
      const id = crypto.randomUUID();
      const pos = b.position || (cnt.rows[0].n + 1);
      await client.query(
        `INSERT INTO agent_slots(id, hub_id, name, avatar, color, persona_prompt, memory_mode, position,
           voice_lang, voice_name, voice_auto_speak, failover_mode, failover_target_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, hub.id, b.name, b.avatar || null, b.color || null, b.persona_prompt || null,
         b.memory_mode || 'private', pos, b.voice_lang || 'id-ID', b.voice_name || null,
         b.voice_auto_speak !== false, b.failover_mode || 'ask', b.failover_target_id || null]);
      const row = await client.query('SELECT * FROM agent_slots WHERE id=$1', [id]);
      return { slot: row.rows[0] };
    });
    if (result.limit) {
      return res.json(409, { error: 'SLOT_LIMIT_REACHED', message: 'Sudah 10 slot aktif. Arsipkan slot lain dulu (slot arsip tidak dihitung).' });
    }
    await audit({ hubId: hub.id, slotId: result.slot.id, action: 'slot:create', status: 'success', correlationId: req.correlationId, params: { name: b.name } });
    res.json(201, { slot: publicSlot(result.slot) });
  });

  route('PATCH', '/slots/:id', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const slot = await db.one('SELECT * FROM agent_slots WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!slot) return res.json(404, { error: 'SLOT_NOT_FOUND' });
    const b = req.body || {};
    const sets = [];
    const params = [slot.id];
    for (const key of EDITABLE) {
      if (b[key] !== undefined) { params.push(b[key]); sets.push(key + '=$' + params.length); }
    }
    // Status & kuota: arsip/pulihkan, dan penanda limit dari sinyal provider
    // (dipakai menguji failover; di produksi diisi Router dari respons limit).
    if (b.status !== undefined) {
      if (!['active', 'archived', 'limited'].includes(b.status)) return res.json(400, { error: 'INVALID_STATUS' });
      if (b.status === 'active' && slot.status !== 'active') {
        const cnt = await db.q("SELECT count(*)::int AS n FROM agent_slots WHERE hub_id=$1 AND status='active' AND id<>$2", [hub.id, slot.id]);
        if (cnt[0].n >= 10) return res.json(409, { error: 'SLOT_LIMIT_REACHED' });
      }
      params.push(b.status); sets.push('status=$' + params.length);
      if (b.status === 'limited') { params.push('limited'); sets.push('quota_state=$' + params.length); }
      if (b.status === 'active') { params.push('ok'); sets.push('quota_state=$' + params.length); }
    }
    if (b.quota_state !== undefined) { params.push(b.quota_state); sets.push('quota_state=$' + params.length); }
    if (b.quota_reset_at !== undefined) { params.push(b.quota_reset_at); sets.push('quota_reset_at=$' + params.length); }
    if (!sets.length) return res.json(400, { error: 'NOTHING_TO_UPDATE' });
    sets.push('updated_at=now()');
    await db.q('UPDATE agent_slots SET ' + sets.join(', ') + ' WHERE id=$1', params);
    const updated = await db.one('SELECT * FROM agent_slots WHERE id=$1', [slot.id]);
    await audit({ hubId: hub.id, slotId: slot.id, action: 'slot:update', status: 'success', correlationId: req.correlationId, params: b });
    res.json(200, { slot: publicSlot(updated) });
  });

  route('DELETE', '/slots/:id', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const slot = await db.one('SELECT * FROM agent_slots WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!slot) return res.json(404, { error: 'SLOT_NOT_FOUND' });
    // Hapus permanen hanya untuk slot yang sudah diarsipkan (PRD 10.1: tenggang arsip).
    if (slot.status !== 'archived') {
      return res.json(409, { error: 'ARCHIVE_FIRST', message: 'Arsipkan slot dulu (PATCH status=archived) sebelum menghapus permanen.' });
    }
    await db.q('DELETE FROM agent_slots WHERE id=$1', [slot.id]);
    await audit({ hubId: hub.id, slotId: slot.id, action: 'slot:delete', status: 'success', correlationId: req.correlationId, params: { name: slot.name } });
    res.json(200, { deleted: true });
  });
}

module.exports = { register };
