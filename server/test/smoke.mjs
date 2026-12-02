/*
 * Uji asap MuseDeck Hub (Tahap 2).
 * Menjalankan server sebagai proses anak TANPA DATABASE_URL (backend
 * pg-mem) lalu memeriksa alur utama: health, login, batas 10 slot,
 * chat dry-run (JSON + SSE), failover "tanya dulu" + handoff, registry
 * konektor, awal OAuth, matriks izin → persetujuan Broker, audit, kuota.
 * Jalankan: npm test
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18099;
const BASE = 'http://127.0.0.1:' + PORT;
const OWNER = 'token-uji-pemilik';
const BROKER_TOKEN = 'token-internal-uji';

const env = {
  ...process.env,
  PORT: String(PORT),
  OWNER_TOKEN: OWNER,
  JWT_SECRET: 'secret-uji-yang-cukup-panjang-123456',
  ENCRYPTION_KEY: 'a'.repeat(64),
  GOOGLE_CLIENT_ID: 'google-client-id-uji',
  GOOGLE_CLIENT_SECRET: 'google-secret-uji',
  GITHUB_CLIENT_ID: 'github-client-id-uji',
  GITHUB_CLIENT_SECRET: 'github-secret-uji',
  BROKER_INTERNAL_TOKEN: BROKER_TOKEN,
  DRYRUN_DELAY_MS: '0',
};
delete env.DATABASE_URL;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; console.log('  ✗ GAGAL:', name, extra !== undefined ? '→ ' + JSON.stringify(extra).slice(0, 300) : ''); }
}

async function waitHealth(tries) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return await r.json(); } catch (e) {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Server tidak menyala');
}

let jwt = '';
async function api(method, p, body, extraHeaders) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: 'Bearer ' + jwt } : {}), ...(extraHeaders || {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await r.text();
  try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  return { status: r.status, data, raw: text };
}

const child = spawn('node', ['src/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));

try {
  console.log('== Health & login ==');
  const health = await waitHealth(40);
  check('health ok', health.status === 'ok', health);
  check('db fallback pg-mem', health.db_mode === 'pg-mem-fallback', health);
  check('mesin ditandai dry-run', health.agent_engine === 'dry-run-placeholder', health);

  const bad = await api('POST', '/auth/login', { token: 'salah' });
  check('login token salah → 401', bad.status === 401, bad);
  const login = await api('POST', '/auth/login', { token: OWNER });
  check('login benar → JWT', login.status === 200 && !!login.data.token, login);
  jwt = login.data.token;
  const noAuth = await fetch(BASE + '/hubs/me/slots');
  check('tanpa JWT → 401', noAuth.status === 401, noAuth.status);

  console.log('== Slot (batas 10 aktif) ==');
  const names = ['Peneliti', 'Programmer', 'Konten', 'Keluarga', 'Slot 5', 'Slot 6', 'Slot 7', 'Slot 8', 'Slot 9', 'Slot 10'];
  const slots = [];
  for (const n of names) {
    const r = await api('POST', '/hubs/me/slots', { name: n });
    check('buat slot ' + n, r.status === 201, r);
    slots.push(r.data.slot);
  }
  const eleventh = await api('POST', '/hubs/me/slots', { name: 'Slot 11' });
  check('slot ke-11 → 409 SLOT_LIMIT_REACHED', eleventh.status === 409 && eleventh.data.error === 'SLOT_LIMIT_REACHED', eleventh);
  const slotList = await api('GET', '/hubs/me/slots');
  check('daftar slot = 10', slotList.data.slots.length === 10, slotList.data.slots.length);

  console.log('== Router resolve ==');
  const rr = await api('POST', '/router/resolve', { text: 'tolong cek repo gadget-sehat, ada PR gagal' });
  check('aturan repo → Programmer', rr.data.slot && rr.data.slot.name === 'Programmer' && rr.data.reason === 'rule:repo', rr.data);

  console.log('== Chat dry-run ==');
  const conv = await api('POST', '/conversations', { slot_id: slots[0].id, title: 'Uji' });
  check('buat percakapan', conv.status === 201, conv);
  const convId = conv.data.conversation.id;
  const msg = await api('POST', '/conversations/' + convId + '/messages', { text: 'Halo, apa kabar?' });
  check('pesan JSON → balasan dry-run', msg.status === 201 && /dry-run/i.test(msg.data.message.content), msg.data);
  const sseRes = await fetch(BASE + '/conversations/' + convId + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt, Accept: 'text/event-stream' },
    body: JSON.stringify({ text: 'Cek repo gadget-sehat dong' }),
  });
  const sseBody = await sseRes.text();
  check('SSE meta+delta+done', sseBody.includes('event: meta') && sseBody.includes('event: delta') && sseBody.includes('event: done'), sseBody.slice(0, 200));
  const msgs = await api('GET', '/conversations/' + convId + '/messages');
  check('riwayat tersimpan (≥4 pesan)', msgs.data.messages.length >= 4, msgs.data.messages.length);

  console.log('== Failover tanya dulu ==');
  const patch = await api('PATCH', '/slots/' + slots[0].id, { status: 'limited' });
  check('tandai slot limited', patch.status === 200 && patch.data.slot.quota_state === 'limited', patch.data);
  const blocked = await api('POST', '/conversations/' + convId + '/messages', { text: 'Lanjutkan ya' });
  check('pesan ke slot limited → 409 + tawaran failover', blocked.status === 409 && blocked.data.error === 'SLOT_LIMITED' && blocked.data.failover_offer.suggested_slot.id === slots[1].id, blocked.data);
  const hand = await api('POST', '/conversations/' + convId + '/handoff', { to_slot_id: slots[1].id });
  check('handoff disetujui → percakapan penerus', hand.status === 201 && hand.data.conversation.continued_from_id === convId && hand.data.conversation.slot_id === slots[1].id, hand.data);
  const cont = await api('POST', '/conversations/' + hand.data.conversation.id + '/messages', { text: 'Siap lanjut' });
  check('percakapan penerus bisa dipakai', cont.status === 201, cont.data);

  console.log('== Konektor & OAuth ==');
  const cat = await api('GET', '/connectors');
  const gmailEntry = cat.data.connectors.find((c) => c.provider === 'gmail');
  const spotifyEntry = cat.data.connectors.find((c) => c.provider === 'spotify');
  check('registry terbuka (gmail+github+spotify…)', cat.data.connectors.length >= 9 && !!gmailEntry && !!spotifyEntry, cat.data.connectors.length);
  check('spotify terdaftar, OAuth belum', spotifyEntry.oauth_implemented === false, spotifyEntry);
  const inst = await api('POST', '/connectors', { provider: 'gmail' });
  check('pasang instance gmail', inst.status === 201 && inst.data.connector.status === 'disconnected', inst.data);
  const gmailId = inst.data.connector.id;
  const start = await api('POST', '/connectors/' + gmailId + '/oauth/start', {});
  check('oauth/start → URL Google + state', start.status === 200 && start.data.url.includes('accounts.google.com') && start.data.url.includes('state='), start.data);
  const badCb = await fetch(BASE + '/oauth/callback/gmail?code=palsu&state=salah');
  const badCbText = await badCb.text();
  check('callback state salah ditolak', badCbText.includes('tidak valid'), badCbText.slice(0, 120));
  const catAfter = await api('GET', '/connectors');
  check('token tidak pernah muncul di API', !JSON.stringify(catAfter.data).includes('access_token'), null);

  console.log('== Matriks izin → Broker → Persetujuan ==');
  const perm1 = await api('PUT', '/connectors/' + gmailId + '/permissions', {
    permissions: [{ slot_id: slots[1].id, action: 'read', policy: 'require_approval' }],
  });
  check('simpan izin require_approval', perm1.status === 200 && perm1.data.permissions.length === 1, perm1.data);
  const noTok = await api('POST', '/broker/execute', { slot_id: slots[1].id, provider: 'gmail', action: 'read' });
  check('/broker/execute tanpa token internal → 403', noTok.status === 403, noTok);
  const exec1 = await api('POST', '/broker/execute',
    { slot_id: slots[1].id, provider: 'gmail', action: 'read', params: { maxResults: 3 } },
    { 'X-Broker-Token': BROKER_TOKEN });
  check('eksekusi → approval_required', exec1.status === 200 && exec1.data.status === 'approval_required', exec1.data);
  const appr = await api('GET', '/approvals?status=pending');
  check('antrean persetujuan berisi 1', appr.data.approvals.length === 1, appr.data.approvals.length);
  const decide = await api('POST', '/approvals/' + appr.data.approvals[0].id + '/decide', { decision: 'rejected' });
  check('tolak persetujuan', decide.status === 200 && decide.data.approval.status === 'rejected', decide.data);
  await api('PUT', '/connectors/' + gmailId + '/permissions', {
    permissions: [{ slot_id: slots[1].id, action: 'read', policy: 'allow' }],
  });
  const exec2 = await api('POST', '/broker/execute',
    { slot_id: slots[1].id, provider: 'gmail', action: 'read' },
    { 'X-Broker-Token': BROKER_TOKEN });
  check('izin allow tapi belum OAuth → not_connected', exec2.status === 200 && exec2.data.status === 'not_connected', exec2.data);
  const execDeny = await api('POST', '/broker/execute',
    { slot_id: slots[2].id, provider: 'gmail', action: 'read' },
    { 'X-Broker-Token': BROKER_TOKEN });
  check('slot tanpa izin → denied (deny-all)', execDeny.status === 200 && execDeny.data.status === 'denied', execDeny.data);

  console.log('== Kuota, maskot, audit ==');
  const quota = await api('GET', '/quota');
  const q1 = quota.data.slots.find((s) => s.slot_id === slots[0].id);
  check('kuota slot limited berlabel Tercatat', q1 && q1.source === 'Tercatat', q1);
  const mascot = await api('GET', '/hubs/me/mascot');
  check('maskot bawaan robot_02', mascot.data.selected_robot === 'robot_02', mascot.data);
  const mascotPut = await api('PUT', '/hubs/me/mascot', { float_x: 0.5, float_y: 0.25 });
  check('simpan posisi maskot', mascotPut.status === 200 && Number(mascotPut.data.float_x) === 0.5, mascotPut.data);
  const auditLog = await api('GET', '/audit?limit=50');
  const actions = auditLog.data.items.map((i) => i.action);
  check('audit mencatat broker & handoff', actions.includes('broker:read') && actions.includes('router:handoff'), actions);

  console.log('\nHasil: ' + passed + ' lolos, ' + failed + ' gagal.');
  process.exitCode = failed ? 1 : 0;
} catch (e) {
  console.error('Uji berhenti karena error:', e);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
}
