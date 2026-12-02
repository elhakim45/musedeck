'use strict';
/* Konfigurasi dari environment. Lihat .env.example untuk daftar lengkap. */
const crypto = require('crypto');

function randomHex(bytes) { return crypto.randomBytes(bytes).toString('hex'); }

const config = {
  port: parseInt(process.env.PORT || '8080', 10),
  version: '0.2.0',
  // Token pemilik: gerbang login tunggal (satu pemilik = satu Hub, PRD Bab 10).
  ownerToken: process.env.OWNER_TOKEN || '',
  ownerId: process.env.OWNER_ID || 'owner',
  jwtSecret: process.env.JWT_SECRET || '',
  // Kunci vault AES-256 (hex 64 char / base64 32 byte). Wajib tetap antar restart.
  encryptionKey: process.env.ENCRYPTION_KEY || '',
  keyVersion: parseInt(process.env.KEY_VERSION || '1', 10),
  databaseUrl: process.env.DATABASE_URL || '',
  oauthRedirectBase: (process.env.OAUTH_REDIRECT_BASE || '').replace(/\/$/, ''),
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  },
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || '',
    clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
  },
  // Endpoint /broker/execute hanya aktif bila token internal ini di-set
  // (PRD Bab 11: internal, service-to-service, tidak terekspos ke klien).
  brokerInternalToken: process.env.BROKER_INTERNAL_TOKEN || '',
  dryRunDelayMs: parseInt(process.env.DRYRUN_DELAY_MS || '12', 10),
};

/* Nilai cadangan untuk uji lokal saja — selalu beri peringatan keras. */
function ensureLocalFallbacks() {
  if (!config.ownerToken) {
    config.ownerToken = 'lokal-' + randomHex(12);
    console.warn('[PERINGATAN] OWNER_TOKEN tidak di-set. Token uji lokal dibuat untuk sesi ini: ' + config.ownerToken);
    console.warn('             Set OWNER_TOKEN di env sebelum deploy agar bisa login setelah restart.');
  }
  if (!config.jwtSecret) {
    config.jwtSecret = randomHex(32);
    console.warn('[PERINGATAN] JWT_SECRET tidak di-set; sesi login tidak bertahan setelah restart.');
  }
  if (!config.encryptionKey) {
    config.encryptionKey = randomHex(32);
    console.warn('[PERINGATAN] ENCRYPTION_KEY tidak di-set; token konektor TIDAK akan bisa dibaca setelah restart.');
  }
  if (!config.oauthRedirectBase) {
    config.oauthRedirectBase = 'http://localhost:' + config.port;
  }
}

module.exports = { config, ensureLocalFallbacks };
