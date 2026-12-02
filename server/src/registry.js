'use strict';
/*
 * Registry konektor TERBUKA (keputusan pemilik Q5 + PRD Bab 8): Broker tidak
 * dibatasi daftar tertentu. Konektor baru ditambahkan sebagai entri registry
 * (metadata + daftar aksi + jenis OAuth) tanpa mengubah inti Broker.
 *
 * Status implementasi Tahap 2:
 * - OAuth NYATA: gmail & github (bukti pertama), drive/calendar/docs memakai
 *   alur Google OAuth yang sama (token tersimpan; eksekusi provider menyusul).
 * - spotify/facebook/instagram/elevenlabs: TERDAFTAR, belum dihubungkan —
 *   pola menambahnya terdokumentasi di README (bagian "Menambah Konektor").
 *
 * Ikon: FR-28 mewajibkan ikon resmi penyedia. URL di bawah menunjuk berkas
 * ikon dari CDN Simple Icons sebagai penanda; untuk produksi, ganti dengan
 * aset dari portal merek resmi masing-masing penyedia (lihat README).
 */
const GOOGLE_SCOPES = {
  gmail: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
  drive: ['https://www.googleapis.com/auth/drive'],
  calendar: ['https://www.googleapis.com/auth/calendar'],
  docs: ['https://www.googleapis.com/auth/documents', 'https://www.googleapis.com/auth/drive.file'],
};

const PROVIDERS = [
  {
    id: 'gmail', name: 'Gmail', oauth: 'google', oauth_implemented: true,
    description: 'Baca & kirim email lewat Google OAuth resmi.',
    scopes: [...GOOGLE_SCOPES.gmail, 'openid', 'email', 'profile'],
    actions: [
      { id: 'read', label: 'Baca email' },
      { id: 'send', label: 'Kirim email' },
    ],
    icon_url: 'https://cdn.simpleicons.org/gmail',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek Google)',
  },
  {
    id: 'github', name: 'GitHub', oauth: 'github', oauth_implemented: true,
    description: 'Baca profil & repositori lewat GitHub OAuth resmi.',
    scopes: ['read:user', 'repo'],
    actions: [
      { id: 'read', label: 'Baca repo & profil' },
      { id: 'push', label: 'Push / tulis repo' },
    ],
    icon_url: 'https://cdn.simpleicons.org/github',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek GitHub)',
  },
  {
    id: 'drive', name: 'Google Drive', oauth: 'google', oauth_implemented: true,
    description: 'Akses berkas Drive lewat Google OAuth resmi.',
    scopes: [...GOOGLE_SCOPES.drive, 'openid', 'email', 'profile'],
    actions: [
      { id: 'read', label: 'Baca berkas' },
      { id: 'write', label: 'Tulis berkas' },
    ],
    icon_url: 'https://cdn.simpleicons.org/googledrive',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek Google)',
  },
  {
    id: 'calendar', name: 'Google Calendar', oauth: 'google', oauth_implemented: true,
    description: 'Baca & kelola acara lewat Google OAuth resmi.',
    scopes: [...GOOGLE_SCOPES.calendar, 'openid', 'email', 'profile'],
    actions: [
      { id: 'read', label: 'Baca acara' },
      { id: 'write', label: 'Buat/ubah acara' },
    ],
    icon_url: 'https://cdn.simpleicons.org/googlecalendar',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek Google)',
  },
  {
    id: 'docs', name: 'Google Docs', oauth: 'google', oauth_implemented: true,
    description: 'Baca & tulis dokumen lewat Google OAuth resmi.',
    scopes: [...GOOGLE_SCOPES.docs, 'openid', 'email', 'profile'],
    actions: [
      { id: 'read', label: 'Baca dokumen' },
      { id: 'write', label: 'Tulis dokumen' },
    ],
    icon_url: 'https://cdn.simpleicons.org/googledocs',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek Google)',
  },
  {
    id: 'spotify', name: 'Spotify', oauth: 'spotify', oauth_implemented: false,
    description: 'Terdaftar di registry; OAuth Spotify belum diimplementasikan.',
    scopes: ['user-read-email', 'user-library-read'],
    actions: [
      { id: 'read', label: 'Baca pustaka' },
      { id: 'control', label: 'Kontrol putar' },
    ],
    icon_url: 'https://cdn.simpleicons.org/spotify',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek Spotify)',
  },
  {
    id: 'facebook', name: 'Facebook', oauth: 'facebook', oauth_implemented: false,
    description: 'Terdaftar di registry; OAuth Meta belum diimplementasikan.',
    scopes: ['public_profile', 'email'],
    actions: [
      { id: 'read', label: 'Baca profil & halaman' },
      { id: 'post', label: 'Posting' },
    ],
    icon_url: 'https://cdn.simpleicons.org/facebook',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek Meta)',
  },
  {
    id: 'instagram', name: 'Instagram', oauth: 'instagram', oauth_implemented: false,
    description: 'Terdaftar di registry; OAuth Meta belum diimplementasikan.',
    scopes: ['instagram_basic'],
    actions: [
      { id: 'read', label: 'Baca profil & media' },
      { id: 'post', label: 'Posting' },
    ],
    icon_url: 'https://cdn.simpleicons.org/instagram',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek Meta)',
  },
  {
    id: 'elevenlabs', name: 'ElevenLabs', oauth: 'api_key', oauth_implemented: false,
    description: 'Terdaftar di registry; koneksi API key belum diimplementasikan. Bukan suara agen (keputusan pemilik) — hanya konektor produksi voice-over.',
    scopes: [],
    actions: [
      { id: 'generate', label: 'Generate suara (voice-over)' },
    ],
    icon_url: 'https://cdn.simpleicons.org/elevenlabs',
    icon_source: 'Simple Icons CDN (penanda; produksi: portal merek ElevenLabs)',
  },
];

function getProvider(id) { return PROVIDERS.find((p) => p.id === id) || null; }

module.exports = { PROVIDERS, getProvider };
