'use strict';
/*
 * =====================================================================
 * MESIN AGEN — ADAPTER PLACEHOLDER (dry-run), BUKAN MUSE SUNGGUHAN.
 * =====================================================================
 * Tahap 2 ini menyediakan pipa lengkap (Router → Broker → audit), tetapi
 * balasan chat dihasilkan adapter echo/dry-run ini. Koneksi akun Muse per
 * slot adalah langkah login pemilik berikutnya (PRD: login resmi per akun
 * oleh pemilik sendiri; sesi/password akun tidak disimpan server ini).
 * Setiap balasan ditandai jujur sebagai dry-run di teksnya.
 * =====================================================================
 */
const { config } = require('./config');

function composeReply({ slot, userText, toolNotes }) {
  const lines = [];
  lines.push('[' + slot.name + ' — mesin dry-run] Saya menerima pesanmu: "' + userText + '"');
  if (toolNotes && toolNotes.length) {
    for (const n of toolNotes) lines.push(n);
  } else {
    lines.push('Di Tahap 2 ini saya belum terhubung ke akun Muse sungguhan, jadi belum bisa mengerjakan isinya — tetapi pesanmu sudah tercatat di server Hub, ter-route ke slot ini, dan tercatat di audit log.');
  }
  lines.push('— Balasan dry-run Tahap 2: mesin Muse belum terhubung ke slot ini.');
  return lines.join('\n');
}

/* Generator streaming: hasilkan kata demi kata (SSE delta). */
async function* streamReply(text) {
  const parts = text.split(/(?<=\s)/);
  for (const part of parts) {
    if (config.dryRunDelayMs > 0) await new Promise((r) => setTimeout(r, config.dryRunDelayMs));
    yield part;
  }
}

module.exports = { composeReply, streamReply, PLACEHOLDER: true };
