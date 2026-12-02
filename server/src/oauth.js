'use strict';
/*
 * OAuth 2.0 nyata untuk Google (Gmail/Drive/Calendar/Docs) dan GitHub.
 * Alur (PRD Bab 8.1 langkah 1): /connect/:provider → redirect ke penyedia →
 * GET /oauth/callback/:provider → code ditukar di server → token masuk vault
 * terenkripsi. State acak berumur 10 menit, terikat ke connector_id.
 */
const crypto = require('crypto');
const { config } = require('./config');
const { getProvider } = require('./registry');

const states = new Map(); // state -> {connectorId, hubId, providerId, expiresAt}
function createState(connectorId, hubId, providerId) {
  const state = crypto.randomBytes(24).toString('hex');
  states.set(state, { connectorId, hubId, providerId, expiresAt: Date.now() + 10 * 60 * 1000 });
  return state;
}
function consumeState(state) {
  const s = states.get(state);
  if (!s) return null;
  states.delete(state);
  if (s.expiresAt < Date.now()) return null;
  return s;
}

function redirectUri(providerId) {
  return config.oauthRedirectBase + '/oauth/callback/' + providerId;
}

function providerCreds(provider) {
  if (provider.oauth === 'google') return config.google;
  if (provider.oauth === 'github') return config.github;
  return null;
}
function oauthConfigured(provider) {
  const c = providerCreds(provider);
  return !!(c && c.clientId && c.clientSecret);
}

function buildAuthUrl(provider, state) {
  if (provider.oauth === 'google') {
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.searchParams.set('client_id', config.google.clientId);
    u.searchParams.set('redirect_uri', redirectUri(provider.id));
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', provider.scopes.join(' '));
    u.searchParams.set('access_type', 'offline');       // agar dapat refresh_token
    u.searchParams.set('prompt', 'consent');
    u.searchParams.set('state', state);
    return u.toString();
  }
  if (provider.oauth === 'github') {
    const u = new URL('https://github.com/login/oauth/authorize');
    u.searchParams.set('client_id', config.github.clientId);
    u.searchParams.set('redirect_uri', redirectUri(provider.id));
    u.searchParams.set('scope', provider.scopes.join(' '));
    u.searchParams.set('state', state);
    return u.toString();
  }
  return null;
}

async function postForm(url, params, headers) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(headers || {}) },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  if (!res.ok || data.error) {
    throw new Error('Penukar token gagal (' + res.status + '): ' + (data.error_description || data.error || text.slice(0, 200)));
  }
  return data;
}
async function getJson(url, headers) {
  const res = await fetch(url, { headers: headers || {} });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  if (!res.ok) throw new Error('Panggilan penyedia gagal (' + res.status + '): ' + text.slice(0, 200));
  return data;
}

/* Tukar authorization code → token + label akun. Mengembalikan bentuk netral. */
async function exchangeCode(provider, code) {
  if (provider.oauth === 'google') {
    const tok = await postForm('https://oauth2.googleapis.com/token', {
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: redirectUri(provider.id),
      grant_type: 'authorization_code',
    });
    let label = null;
    try {
      const info = await getJson('https://openidconnect.googleapis.com/v1/userinfo', {
        Authorization: 'Bearer ' + tok.access_token,
      });
      label = info.email || info.name || null;
    } catch (e) { /* label opsional */ }
    return {
      tokens: {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token || null,
        token_type: tok.token_type || 'Bearer',
        scope: tok.scope || provider.scopes.join(' '),
      },
      expiresAt: tok.expires_in ? new Date(Date.now() + tok.expires_in * 1000) : null,
      accountLabel: label,
      scopes: (tok.scope || '').split(' ').filter(Boolean),
    };
  }
  if (provider.oauth === 'github') {
    const tok = await postForm('https://github.com/login/oauth/access_token', {
      code,
      client_id: config.github.clientId,
      client_secret: config.github.clientSecret,
      redirect_uri: redirectUri(provider.id),
    }, { Accept: 'application/json' });
    let label = null;
    try {
      const user = await getJson('https://api.github.com/user', {
        Authorization: 'Bearer ' + tok.access_token,
        'User-Agent': 'MuseDeck-Hub',
        Accept: 'application/vnd.github+json',
      });
      label = user.login || user.name || null;
    } catch (e) { /* label opsional */ }
    return {
      tokens: {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token || null,
        token_type: tok.token_type || 'bearer',
        scope: tok.scope || provider.scopes.join(','),
      },
      expiresAt: null, // token OAuth GitHub klasik tidak kedaluwarsa
      accountLabel: label,
      scopes: (tok.scope || '').split(',').filter(Boolean),
    };
  }
  throw new Error('OAuth belum diimplementasikan untuk penyedia: ' + provider.id);
}

async function refreshGoogleToken(refreshToken) {
  const tok = await postForm('https://oauth2.googleapis.com/token', {
    refresh_token: refreshToken,
    client_id: config.google.clientId,
    client_secret: config.google.clientSecret,
    grant_type: 'refresh_token',
  });
  return { access_token: tok.access_token, expires_in: tok.expires_in, scope: tok.scope };
}

module.exports = {
  createState, consumeState, redirectUri,
  oauthConfigured, buildAuthUrl, exchangeCode, refreshGoogleToken,
};
