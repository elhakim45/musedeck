'use strict';
/*
 * Vault token konektor — AES-256-GCM (PRD Bab 8 & 10: connector_secrets).
 * Token disimpan sebagai JSON terenkripsi {access_token, refresh_token,
 * token_type, scope}. Dekripsi hanya terjadi di memori server saat Broker
 * mengeksekusi; token TIDAK pernah masuk respons API.
 */
const crypto = require('crypto');
const { config } = require('./config');
const db = require('./db');

function getKey() {
  const raw = config.encryptionKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  const b = Buffer.from(raw, 'base64');
  if (b.length === 32) return b;
  throw new Error('ENCRYPTION_KEY tidak valid: pakai hex 64 karakter (32 byte) atau base64 32 byte.');
}

function encryptJson(obj) {
  const key = getKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: Buffer.concat([tag, ct]).toString('base64'),
    nonce: iv.toString('base64'),
    keyVersion: config.keyVersion,
  };
}

function decryptJson(ciphertextB64, nonceB64) {
  const key = getKey();
  const buf = Buffer.from(ciphertextB64, 'base64');
  const tag = buf.subarray(0, 16);
  const ct = buf.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(nonceB64, 'base64'));
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

/* Enkripsi/dekripsi generik (dipakai juga untuk paket konteks failover, PRD 9.3). */
function encryptText(text) { return encryptJson({ v: text }); }
function decryptText(ciphertextB64, nonceB64) { return decryptJson(ciphertextB64, nonceB64).v; }

async function storeTokens(connectorId, tokens, expiresAt) {
  const enc = encryptJson(tokens);
  const existing = await db.one('SELECT connector_id FROM connector_secrets WHERE connector_id = $1', [connectorId]);
  if (existing) {
    await db.q(
      'UPDATE connector_secrets SET ciphertext=$2, nonce=$3, key_version=$4, expires_at=$5, updated_at=now() WHERE connector_id=$1',
      [connectorId, enc.ciphertext, enc.nonce, enc.keyVersion, expiresAt]);
  } else {
    await db.q(
      'INSERT INTO connector_secrets(connector_id, ciphertext, nonce, key_version, expires_at) VALUES ($1,$2,$3,$4,$5)',
      [connectorId, enc.ciphertext, enc.nonce, enc.keyVersion, expiresAt]);
  }
}

async function readTokens(connectorId) {
  const row = await db.one('SELECT * FROM connector_secrets WHERE connector_id = $1', [connectorId]);
  if (!row) return null;
  const tokens = decryptJson(row.ciphertext, row.nonce);
  return { tokens, expiresAt: row.expires_at };
}

async function deleteTokens(connectorId) {
  await db.q('DELETE FROM connector_secrets WHERE connector_id = $1', [connectorId]);
}

/*
 * Ambil access token yang masih berlaku. Bila kedaluwarsa dan ada
 * refresh_token Google → rotasi terpusat oleh Broker (PRD 8.1 langkah 3:
 * semua slot otomatis memakai token terbaru — inilah "sinkron"-nya).
 */
async function getValidAccessToken(connector, oauthHelpers) {
  const data = await readTokens(connector.id);
  if (!data) return null;
  const { tokens, expiresAt } = data;
  const stillValid = !expiresAt || new Date(expiresAt).getTime() > Date.now() + 30000;
  if (stillValid) return tokens.access_token;
  if (tokens.refresh_token && oauthHelpers && oauthHelpers.refreshGoogleToken) {
    const fresh = await oauthHelpers.refreshGoogleToken(tokens.refresh_token);
    const merged = { ...tokens, ...fresh };
    const newExpiry = fresh.expires_in ? new Date(Date.now() + fresh.expires_in * 1000) : null;
    await storeTokens(connector.id, merged, newExpiry);
    return merged.access_token;
  }
  return tokens.access_token; // token GitHub klasik tidak kedaluwarsa; kembalikan apa adanya
}

module.exports = {
  encryptJson, decryptJson, encryptText, decryptText,
  storeTokens, readTokens, deleteTokens, getValidAccessToken,
};
