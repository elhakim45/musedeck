'use strict';
/*
 * Rute percakapan: buat utas, kirim pesan (streaming SSE — PRD Bab 11 memakai
 * WebSocket chat.stream; SSE adalah padanan satu-arah yang dipakai Tahap 2
 * ini dan didukung langsung oleh klien), Router resolve, handoff failover,
 * dan sesi Dewan (v3, versi sederhana dry-run).
 *
 * Balasan chat berasal dari adapter DRY-RUN (src/engine.js) — placeholder
 * jujur, bukan Muse sungguhan. Niat memakai konektor (kata "email"/"repo")
 * diteruskan ke Connector Broker sungguhan agar pipa izin/vault/audit teruji.
 */
const crypto = require('crypto');
const { route } = require('../server');
const db = require('../db');
const auth = require('../auth');
const router = require('../router');
const broker = require('../broker');
const engine = require('../engine');
const { audit } = require('../audit');
const { publicSlot } = require('./hub');

async function toolNotes(hubId, slot, text, correlationId) {
  const notes = [];
  const intents = [];
  if (/(email|gmail|surat elektronik)/i.test(text)) intents.push({ provider: 'gmail', action: 'read', label: 'Gmail · Baca email' });
  if (/(github|repo|repositori)/i.test(text)) intents.push({ provider: 'github', action: 'read', label: 'GitHub · Baca repo & profil' });
  for (const it of intents) {
    const r = await broker.execute({
      hubId, slotId: slot.id, connectorRef: it.provider, action: it.action,
      params: { maxResults: 5 }, correlationId,
    });
    if (r.status === 'success' && it.provider === 'gmail') {
      const items = (r.result.messages || []).map((m) => '• ' + m.subject + ' — ' + m.from).join('\n');
      notes.push('Hasil Broker (' + it.label + '):\n' + (items || '(kotak masuk kosong)'));
    } else if (r.status === 'success' && it.provider === 'github') {
      const repos = (r.result.recent_repos || []).map((x) => '• ' + x.name).join('\n');
      notes.push('Hasil Broker (' + it.label + '): akun ' + r.result.login + '\n' + repos);
    } else if (r.status === 'approval_required') {
      notes.push('Broker: aksi ' + it.label + ' menunggu persetujuanmu (ID persetujuan ' + r.approval_id + ', berlaku 15 menit).');
    } else {
      notes.push('Broker: aksi ' + it.label + ' berstatus ' + r.status + ' — ' + (r.message || ''));
    }
  }
  return notes;
}

function register() {
  route('POST', '/conversations', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const b = req.body || {};
    const resolved = await router.resolve(hub.id, {
      slotId: b.slot_id, channel: b.channel, externalId: b.external_id, text: b.title,
    });
    if (!resolved.slot) return res.json(409, { error: 'NO_ACTIVE_SLOT', message: 'Buat slot agen dulu.' });
    const id = crypto.randomUUID();
    await db.q(
      'INSERT INTO conversations(id, hub_id, slot_id, channel, title) VALUES ($1,$2,$3,$4,$5)',
      [id, hub.id, resolved.slot.id, b.channel || 'app', b.title || null]);
    const conv = await db.one('SELECT * FROM conversations WHERE id=$1', [id]);
    res.json(201, { conversation: conv, route_reason: resolved.reason });
  });

  route('GET', '/conversations', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    let sql = 'SELECT * FROM conversations WHERE hub_id=$1';
    const params = [hub.id];
    if (req.query.slot_id) { params.push(req.query.slot_id); sql += ' AND slot_id=$' + params.length; }
    sql += ' ORDER BY updated_at DESC LIMIT 100';
    res.json(200, { conversations: await db.q(sql, params) });
  });

  route('GET', '/conversations/:id/messages', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const conv = await db.one('SELECT * FROM conversations WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!conv) return res.json(404, { error: 'CONVERSATION_NOT_FOUND' });
    const msgs = await db.q('SELECT * FROM messages WHERE conversation_id=$1 ORDER BY created_at ASC LIMIT 500', [conv.id]);
    res.json(200, { messages: msgs });
  });

  route('POST', '/conversations/:id/messages', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    let conv = await db.one('SELECT * FROM conversations WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!conv) return res.json(404, { error: 'CONVERSATION_NOT_FOUND' });
    const text = (req.body && req.body.text) || '';
    if (!text.trim()) return res.json(400, { error: 'TEXT_REQUIRED' });
    const inputMode = (req.body && req.body.input_mode) || 'typed';
    const wantsStream = /text\/event-stream/.test(req.headers.accept || '');
    let slot = await db.one('SELECT * FROM agent_slots WHERE id=$1', [conv.slot_id]);
    let failoverNote = null;

    /* --- Failover kuota (PRD 9.2): slot limited → tanya dulu / otomatis --- */
    if (slot && router.slotIsLimited(slot)) {
      const target = await router.suggestTarget(hub.id, slot);
      if (slot.failover_mode === 'auto' && target) {
        const fromName = slot.name;
        const h = await router.handoff({ hubId: hub.id, conversation: conv, toSlot: target, correlationId: req.correlationId });
        conv = h.conversation;
        slot = target;
        failoverNote = 'Dilanjutkan dari slot ' + fromName + ' karena limit (failover otomatis, opt-in slot).';
      } else {
        const offer = {
          from_slot_id: slot.id, from_slot_name: slot.name,
          quota_reset_at: slot.quota_reset_at,
          suggested_slot: target ? { id: target.id, name: target.name } : null,
          policy: 'ask', // bawaan Q2: tanya dulu
        };
        if (wantsStream) {
          res.sseStart();
          res.sse('failover_offer', offer);
          res.sse('done', { status: 'failover_offer' });
          return res.end();
        }
        return res.json(409, { error: 'SLOT_LIMITED', message: 'Slot mencapai limit kuota. Setujui failover untuk melanjutkan di slot cadangan, atau antrekan pesan.', failover_offer: offer });
      }
    }

    /* --- Simpan pesan pengguna, jalankan Broker bila ada niat konektor --- */
    await db.q(
      'INSERT INTO messages(id, conversation_id, hub_id, slot_id, role, content, input_mode) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [crypto.randomUUID(), conv.id, hub.id, slot.id, 'user', text, inputMode]);
    const notes = await toolNotes(hub.id, slot, text, req.correlationId);
    if (failoverNote) notes.unshift(failoverNote);
    const reply = engine.composeReply({ slot, userText: text, toolNotes: notes });
    const assistantId = crypto.randomUUID();

    if (wantsStream) {
      res.sseStart();
      res.sse('meta', { slot: publicSlot(slot), route_reason: 'conversation', engine: 'dry-run-placeholder' });
      for await (const chunk of engine.streamReply(reply)) res.sse('delta', { text: chunk });
      await db.q(
        'INSERT INTO messages(id, conversation_id, hub_id, slot_id, role, content, input_mode) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [assistantId, conv.id, hub.id, slot.id, 'assistant', reply, 'typed']);
      await db.q('UPDATE conversations SET updated_at=now() WHERE id=$1', [conv.id]);
      res.sse('done', { message_id: assistantId, conversation_id: conv.id });
      res.end();
    } else {
      await db.q(
        'INSERT INTO messages(id, conversation_id, hub_id, slot_id, role, content, input_mode) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [assistantId, conv.id, hub.id, slot.id, 'assistant', reply, 'typed']);
      await db.q('UPDATE conversations SET updated_at=now() WHERE id=$1', [conv.id]);
      res.json(201, {
        message: { id: assistantId, role: 'assistant', content: reply },
        slot: publicSlot(slot), engine: 'dry-run-placeholder',
      });
    }
    await audit({ hubId: hub.id, slotId: slot.id, action: 'chat:message', status: 'success', correlationId: req.correlationId, params: { conversation_id: conv.id, input_mode: inputMode } });
  });

  /* --- Pratinjau keputusan Router (PRD 11.1) --- */
  route('POST', '/router/resolve', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const b = req.body || {};
    const r = await router.resolve(hub.id, { slotId: b.slot_id, channel: b.channel, externalId: b.external_id, text: b.text });
    res.json(200, { slot: publicSlot(r.slot), reason: r.reason });
  });

  /* --- Failover manual: setujui → handoff; tolak/antre → jobs_queue (PRD 9.2) --- */
  route('POST', '/conversations/:id/handoff', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const conv = await db.one('SELECT * FROM conversations WHERE hub_id=$1 AND id=$2', [hub.id, req.params.id]);
    if (!conv) return res.json(404, { error: 'CONVERSATION_NOT_FOUND' });
    const b = req.body || {};
    const fromSlot = await db.one('SELECT * FROM agent_slots WHERE id=$1', [conv.slot_id]);
    if (b.decision === 'queue') {
      const runAfter = fromSlot && fromSlot.quota_reset_at ? fromSlot.quota_reset_at : new Date(Date.now() + 3600 * 1000);
      const jobId = crypto.randomUUID();
      await db.q(
        'INSERT INTO jobs_queue(id, hub_id, slot_id, payload, run_after) VALUES ($1,$2,$3,$4::jsonb,$5)',
        [jobId, hub.id, conv.slot_id, JSON.stringify({ type: 'deferred_message', conversation_id: conv.id, text: b.text || null }), runAfter]);
      await audit({ hubId: hub.id, slotId: conv.slot_id, action: 'router:queue', status: 'success', correlationId: req.correlationId, params: { conversation_id: conv.id } });
      return res.json(202, { queued: true, job_id: jobId, run_after: runAfter });
    }
    let target = null;
    if (b.to_slot_id) target = await db.one('SELECT * FROM agent_slots WHERE hub_id=$1 AND id=$2', [hub.id, b.to_slot_id]);
    if (!target && fromSlot) target = await router.suggestTarget(hub.id, fromSlot);
    if (!target) return res.json(409, { error: 'NO_FAILOVER_TARGET', message: 'Tidak ada slot cadangan yang aktif.' });
    const h = await router.handoff({ hubId: hub.id, conversation: conv, toSlot: target, correlationId: req.correlationId });
    res.json(201, {
      conversation: h.conversation, package_id: h.package_id,
      note: 'Paket konteks terenkripsi dibuat (kedaluwarsa 24 jam). Slot penerus menerima ringkasan utas ini saja — bukan memori privat slot asal.',
    });
  });

  /* --- Dewan (v3, versi sederhana: jawaban dry-run tiap slot + konsensus) --- */
  route('POST', '/council', auth.requireAuth, async (req, res) => {
    const hub = await auth.getOrCreateHub();
    const b = req.body || {};
    if (!b.question || !Array.isArray(b.slot_ids) || !b.slot_ids.length) {
      return res.json(400, { error: 'QUESTION_AND_SLOTS_REQUIRED' });
    }
    const id = crypto.randomUUID();
    const summarizer = b.summarizer_slot_id || b.slot_ids[0];
    const consensus = '[Dewan — dry-run] Konsensus placeholder: ' + b.slot_ids.length +
      ' slot menerima pertanyaan yang sama. Mesin Muse belum terhubung, jadi belum ada konsensus sungguhan.';
    await db.q(
      'INSERT INTO council_sessions(id, hub_id, question, slot_ids, summarizer_slot_id, consensus) VALUES ($1,$2,$3,$4::jsonb,$5,$6)',
      [id, hub.id, b.question, JSON.stringify(b.slot_ids), summarizer, consensus]);
    const session = await db.one('SELECT * FROM council_sessions WHERE id=$1', [id]);
    res.json(201, { session, engine: 'dry-run-placeholder' });
  });
}

module.exports = { register };
