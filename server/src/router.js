'use strict';
/*
 * Agent Router (PRD Bab 9): memilih slot dengan prioritas
 * eksplisit → pemetaan saluran → aturan kata kunci → default Hub,
 * serta failover kuota dengan paket konteks terenkripsi (Bab 9.2/9.3).
 * Failover bawaan = "tanya dulu" (keputusan Q2); otomatis hanya bila
 * slot meng-opt-in (failover_mode = 'auto').
 */
const crypto = require('crypto');
const db = require('./db');
const vault = require('./vault');
const { audit } = require('./audit');

const RULES = [
  { rx: /(repo|github|kode|bug|pull request|ci\b)/i, slotRx: /(program|kode|dev)/i, reason: 'rule:repo' },
  { rx: /(zakat|wakaf|jurnal|penelitian|artikel|manuskrip|fatwa)/i, slotRx: /(peneliti|riset|ilmiah)/i, reason: 'rule:penelitian' },
  { rx: /(video|konten|voice|narasi|thumbnail)/i, slotRx: /(konten|kreatif|media)/i, reason: 'rule:konten' },
  { rx: /(keluarga|anak|jadwal|belanja|rumah)/i, slotRx: /(keluarga|asisten)/i, reason: 'rule:keluarga' },
];

async function activeSlots(hubId) {
  return db.q("SELECT * FROM agent_slots WHERE hub_id=$1 AND status IN ('active','limited') ORDER BY position ASC", [hubId]);
}

async function resolve(hubId, { slotId, channel, externalId, text }) {
  const slots = await activeSlots(hubId);
  if (!slots.length) return { slot: null, reason: 'no_slot' };
  // 1. Eksplisit
  if (slotId) {
    const s = slots.find((x) => x.id === slotId);
    if (s) return { slot: s, reason: 'explicit' };
  }
  // 2. Pemetaan persisten saluran
  if (channel && externalId) {
    const b = await db.one('SELECT * FROM channel_bindings WHERE hub_id=$1 AND channel=$2 AND external_id=$3', [hubId, channel, externalId]);
    if (b && b.slot_id) {
      const s = slots.find((x) => x.id === b.slot_id);
      if (s) return { slot: s, reason: 'channel_binding' };
    }
  }
  // 3. Aturan kata kunci pemilik (bawaan)
  if (text) {
    for (const rule of RULES) {
      if (rule.rx.test(text)) {
        const s = slots.find((x) => rule.slotRx.test(x.name) || rule.slotRx.test(x.persona_prompt || ''));
        if (s) return { slot: s, reason: rule.reason };
      }
    }
  }
  // 5. Default Hub
  const hub = await db.one('SELECT * FROM hubs WHERE id=$1', [hubId]);
  if (hub && hub.default_slot_id) {
    const s = slots.find((x) => x.id === hub.default_slot_id);
    if (s) return { slot: s, reason: 'hub_default' };
  }
  return { slot: slots[0], reason: 'first_active' };
}

function slotIsLimited(slot) {
  return slot.status === 'limited' || slot.quota_state === 'limited';
}

/* Slot cadangan: pilihan pemilik (failover_target_id) → slot aktif lain pertama. */
async function suggestTarget(hubId, fromSlot) {
  const slots = await activeSlots(hubId);
  if (fromSlot.failover_target_id) {
    const t = slots.find((x) => x.id === fromSlot.failover_target_id && x.id !== fromSlot.id && !slotIsLimited(x));
    if (t) return t;
  }
  return slots.find((x) => x.id !== fromSlot.id && !slotIsLimited(x)) || null;
}

/* Paket konteks (PRD 9.3): ringkasan ±800 kata + 20 pesan terakhir verbatim. */
async function buildContextPackage(conversation) {
  const msgs = await db.q(
    'SELECT role, content, created_at FROM messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 20',
    [conversation.id]);
  const last = msgs.reverse();
  const words = [];
  for (const m of await db.q('SELECT role, content FROM messages WHERE conversation_id=$1 ORDER BY created_at ASC', [conversation.id])) {
    words.push((m.role === 'user' ? 'Pengguna: ' : 'Agen: ') + m.content);
    if (words.join(' ').split(/\s+/).length > 800) break;
  }
  let summary = words.join('\n');
  const parts = summary.split(/\s+/);
  if (parts.length > 800) summary = parts.slice(0, 800).join(' ') + '…';
  return {
    from_conversation_id: conversation.id,
    summary,
    last_messages: last.map((m) => ({ role: m.role, content: m.content, created_at: m.created_at })),
    created_at: new Date().toISOString(),
  };
}

/*
 * Handoff: simpan paket TERENKRIPSI (kedaluwarsa 24 jam), buka percakapan
 * penerus dengan penanda continued_from_id + instruksi penerus (PRD 9.3:
 * slot penerus tidak boleh mengklaim sebagai slot asal; paket tidak memuat
 * token/kredensial/memori privat di luar utas ini).
 */
async function handoff({ hubId, conversation, toSlot, correlationId }) {
  const pkg = await buildContextPackage(conversation);
  const enc = vault.encryptText(JSON.stringify(pkg));
  const pkgId = crypto.randomUUID();
  const expires = new Date(Date.now() + 24 * 3600 * 1000);
  const newConvId = crypto.randomUUID();
  await db.q(
    `INSERT INTO handoff_packages(id, hub_id, from_slot_id, to_slot_id, from_conversation_id, new_conversation_id, ciphertext, nonce, key_version, expires_at, consumed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())`,
    [pkgId, hubId, conversation.slot_id, toSlot.id, conversation.id, newConvId, enc.ciphertext, enc.nonce, enc.keyVersion, expires]);
  const title = (conversation.title || 'Percakapan') + ' (lanjutan)';
  await db.q(
    `INSERT INTO conversations(id, hub_id, slot_id, channel, title, continued_from_id)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [newConvId, hubId, toSlot.id, conversation.channel, title, conversation.id]);
  const instruction =
    'Kamu melanjutkan pekerjaan slot sebelumnya karena slot itu mencapai limit kuota. ' +
    'Jangan mengklaim sebagai slot asal. Berikut ringkasan konteks utas yang dilanjutkan:\n\n' + pkg.summary;
  await db.q(
    `INSERT INTO messages(id, conversation_id, hub_id, slot_id, role, content, input_mode)
     VALUES ($1,$2,$3,$4,'system',$5,'typed')`,
    [crypto.randomUUID(), newConvId, hubId, toSlot.id, instruction]);
  await audit({
    hubId, slotId: toSlot.id, action: 'router:handoff', status: 'success', correlationId,
    params: { from_slot: conversation.slot_id, from_conversation: conversation.id, package_id: pkgId },
  });
  const newConv = await db.one('SELECT * FROM conversations WHERE id=$1', [newConvId]);
  return { package_id: pkgId, conversation: newConv };
}

module.exports = { resolve, slotIsLimited, suggestTarget, buildContextPackage, handoff, activeSlots };
