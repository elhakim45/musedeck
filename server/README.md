# MuseDeck Server — Hub + Connector Broker (Tahap 2)

Server pusat MuseDeck sesuai PRD v1.7 (Bab 7–15): **API Gateway + Agent Router + Conversation Service + Connector Broker + Approval Center** dalam satu proses Node.js (monolit modular, PRD Bab 7.1), dengan:

- REST API sesuai Bab 11 PRD + streaming chat **SSE** (padanan satu-arah dari WebSocket `chat.stream` di PRD).
- Skema PostgreSQL persis Bab 10 PRD (lihat pemetaan di bawah).
- **Vault token AES-256-GCM** — token konektor hanya tersimpan terenkripsi di tabel `connector_secrets`, tidak pernah dikirim ke aplikasi.
- **Matriks izin per slot per aksi** (deny / allow / require_approval / allow_with_limit), bawaan **deny-all**.
- **Pusat Persetujuan** (item kedaluwarsa 15 menit) dan **audit log append-only**.
- **Agent Router + failover kuota "tanya dulu"** (keputusan Q2) dengan paket konteks terenkripsi (kedaluwarsa 24 jam, Bab 9.3).

> **Kejujuran Tahap 2:** mesin agen saat ini adalah **adapter dry-run (placeholder)** — balasan chat adalah echo terstruktur yang ditandai jelas sebagai dry-run. Koneksi akun Muse per slot adalah langkah login pemilik berikutnya (login resmi per akun oleh pemilik sendiri; server ini tidak menyimpan password/sesi akun Muse). Jangan menganggap chat sudah dijawab Muse sungguhan.

---

## 1. Deploy GRATIS — langkah demi langkah

Target: **Supabase** (PostgreSQL gratis) + **Render free tier** (service Node.js). Alternatif Railway: file `railway.json` + `Dockerfile` sudah disiapkan.

### Langkah A — Buat proyek Supabase (basis data)

1. Buka https://supabase.com → **New project** (paket Free). Beri nama, misalnya `musedeck`. Simpan **database password** yang Anda buat.
2. Setelah proyek jadi: **Settings → Database → Connection string → URI**. Pakai varian **Transaction pooler (port 6543)** — bentuknya kira-kira:
   `postgres://postgres.xxxxx:[PASSWORD]@aws-0-....pooler.supabase.com:6543/postgres`
3. Salin string itu; akan ditempel sebagai `DATABASE_URL` di Render. *(Tabel TIDAK perlu dibuat manual — migrasi berjalan otomatis saat server pertama kali menyala.)*

### Langkah B — Siapkan rahasia

Buat nilai-nilai ini dan simpan di pengelola kata sandi Anda:

| Env | Cara membuat |
|---|---|
| `OWNER_TOKEN` | Kata sandi login Hub Anda sendiri — acak, panjang (≥ 24 karakter). Ini yang dipakai aplikasi untuk login. |
| `JWT_SECRET` | Acak, panjang, **beda** dari OWNER_TOKEN. |
| `ENCRYPTION_KEY` | Jalankan: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` → 64 karakter hex. **Jangan pernah diganti setelah ada konektor terhubung** — token lama tidak akan bisa dibaca. |
| `BROKER_INTERNAL_TOKEN` | Acak, panjang (boleh dibiarkan dibuat Render lewat `generateValue`). |

### Langkah C — Buat repo & deploy ke Render

1. Buat repo GitHub **`musedeck`** (publik, kosong) — repo gabungan aplikasi + server, atau repo khusus server; yang penting folder ini (`musedeck-server`) ter-push ke sana. *(Repo ini juga yang menunggu dibuat manual untuk aplikasi Tahap 1.)*
2. Buka https://render.com → **New → Web Service** → hubungkan repo → arahkan **Root Directory** ke folder server ini bila repo berisi banyak folder.
3. Render membaca `render.yaml` di folder ini (Blueprint) atau isi manual: Build Command `npm install`, Start Command `npm start`, Plan **Free**.
4. Di tab **Environment**, isi semua env dari `.env.example`:
   - `DATABASE_URL` ← dari Langkah A
   - `OWNER_TOKEN`, `JWT_SECRET`, `ENCRYPTION_KEY`, `BROKER_INTERNAL_TOKEN` ← dari Langkah B
   - `OAUTH_REDIRECT_BASE` ← URL service Anda, mis. `https://musedeck-hub.onrender.com` (tanpa `/` di akhir). Isi **setelah** service pertama kali dibuat dan URL-nya diketahui, lalu redeploy.
   - `GOOGLE_CLIENT_ID/SECRET`, `GITHUB_CLIENT_ID/SECRET` ← dari Langkah D (boleh menyusul).
5. **Deploy.** Log harus menampilkan `migrasi diterapkan: 001_init.sql` lalu `musedeck-hub ... mendengarkan`.

> Catatan free tier Render: service **tidur setelah ±15 menit tanpa trafik** dan butuh ±1 menit untuk bangun saat ada permintaan pertama. Wajar untuk uji coba.

### Langkah D — Uji dari luar

1. Buka `https://<service>.onrender.com/health` → harus membalas `{"status":"ok", ..., "db_mode":"postgres", "agent_engine":"dry-run-placeholder"}`.
2. Login: `POST /auth/login` dengan body `{"token":"<OWNER_TOKEN>"}` → dapat JWT.
3. Di aplikasi MuseDeck: **Pengaturan → Server Hub** → isi URL service → **Simpan URL** → **Uji Koneksi** → status harus "TERHUBUNG ✓".

### Langkah E — Daftarkan OAuth Gmail & GitHub (dilakukan pemilik sendiri)

**Google (Gmail/Drive/Calendar/Docs):**
1. https://console.cloud.google.com → buat project → **APIs & Services → Enable APIs**: Gmail API, Google Drive API, Google Calendar API, Google Docs API.
2. **OAuth consent screen**: External, isi nama aplikasi; tambahkan email Anda sebagai **Test user** (mode Testing cukup untuk pemakaian pribadi).
3. **Credentials → Create Credentials → OAuth client ID (Web application)**. Daftarkan **Authorized redirect URIs** (satu per konektor Google):
   - `<OAUTH_REDIRECT_BASE>/oauth/callback/gmail`
   - `<OAUTH_REDIRECT_BASE>/oauth/callback/drive`
   - `<OAUTH_REDIRECT_BASE>/oauth/callback/calendar`
   - `<OAUTH_REDIRECT_BASE>/oauth/callback/docs`
4. Salin Client ID & Secret ke env Render (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) → redeploy.

**GitHub:**
1. https://github.com/settings/developers → **New OAuth App**.
2. **Authorization callback URL**: `<OAUTH_REDIRECT_BASE>/oauth/callback/github`.
3. Salin Client ID & Secret ke env Render (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`) → redeploy.

**Menghubungkan akun Anda (sekali per konektor):**
1. Login API (dapat JWT) → `POST /connectors` `{"provider":"gmail"}` → dapat `connector.id`.
2. `POST /connectors/<id>/oauth/start` → dapat `url` → buka di browser → **login & setujui dengan akun Anda sendiri** → halaman "Terhubung ✓". Token masuk vault terenkripsi; tidak pernah ditampilkan lagi.
3. Atur izin: `PUT /connectors/<id>/permissions` — bawaan semua slot **deny**; naikkan seperlunya, mis. slot riset `gmail:read = allow`, `gmail:send = require_approval`.
4. Uji: kirim pesan chat berisi kata "email" ke slot itu, atau panggil Broker internal — hasil eksekusi & seluruh keputusan tercatat di `GET /audit`.

---

## 2. Langkah yang WAJIB dilakukan pemilik sendiri (tidak bisa diwakilkan)

1. **Membuat akun Supabase & Render** dan proyek/service-nya (Langkah A & C).
2. **Membuat repo GitHub `musedeck`** (GitHub App Muse tidak berizin membuat repo baru).
3. **Membuat kredensial OAuth** di Google Cloud Console & GitHub (Langkah E) — terikat akun Anda.
4. **Login OAuth Gmail/GitHub Anda sendiri** saat menghubungkan konektor (tidak ada yang boleh memasukkan kata sandi Anda selain Anda).
5. **Menghubungkan slot agen Muse** — langkah berikutnya setelah Tahap 2 ini: login resmi per akun Muse oleh Anda sendiri, satu per satu. Server ini tidak menyimpan password/cookie sesi akun.
6. **WhatsApp** (tahap lanjutan): mendaftarkan nomor + aplikasi di Meta WhatsApp Business Platform dan mengisi `WHATSAPP_VERIFY_TOKEN`. Kerangka webhook-nya (`POST /webhooks/whatsapp`) sudah ada.

---

## 3. API ringkas (semua kecuali /health & callback OAuth butuh `Authorization: Bearer <JWT>`)

| Endpoint | Keterangan |
|---|---|
| `GET /health` | Status server, mode DB, penanda mesin dry-run |
| `POST /auth/login` | `{token: OWNER_TOKEN}` → JWT 7 hari |
| `GET /hubs/me` | Profil Hub + jumlah slot aktif |
| `GET/POST /hubs/me/slots` | Daftar/buat slot — **409 `SLOT_LIMIT_REACHED`** bila 10 aktif |
| `PATCH/DELETE /slots/:id` | Ubah persona/kuota/failover; arsip; hapus (hanya dari arsip) |
| `POST /conversations`, `GET /conversations` | Buat & daftar utas (Router memilih slot) |
| `POST /conversations/:id/messages` | Kirim pesan; `Accept: text/event-stream` → SSE `meta/delta/done`; slot limited → **409 + `failover_offer`** (atau event SSE `failover_offer`) |
| `POST /router/resolve` | Pratinjau slot terpilih + alasannya |
| `POST /conversations/:id/handoff` | `{to_slot_id}` → paket konteks terenkripsi + utas penerus; `{decision:"queue"}` → antre ke `jobs_queue` |
| `GET /connectors` | Katalog registry terbuka + status pemasangan |
| `POST /connectors`, `POST /connectors/:id/oauth/start` | Pasang instance; mulai OAuth (balas URL) |
| `GET /connect/:provider` | Pintasan browser: redirect ke penyedia |
| `GET /oauth/callback/:provider` | Callback penyedia (publik, divalidasi state) |
| `DELETE /connectors/:id` | Cabut: token vault dihapus, semua slot kehilangan akses |
| `GET/PUT /connectors/:id/permissions` | Matriks izin per slot per aksi (satu transaksi) |
| `POST /broker/execute` | **Internal** — hanya dengan header `X-Broker-Token` = `BROKER_INTERNAL_TOKEN`; mati (404) bila env itu kosong |
| `GET /approvals`, `POST /approvals/:id/decide` | Pusat Persetujuan; keputusan `approved` mengeksekusi aksi tertunda |
| `GET /quota` | Kuota per slot **dengan label sumber** (Tercatat/Estimasi, PRD 9.4) |
| `GET /audit` | Penelusuran audit (filter `slot_id`, `connector_id`, `action`) |
| `GET/PUT /hubs/me/theme`, `GET/PUT /hubs/me/mascot` | Tema & maskot Hub (FR-25/31) |
| `POST /council` | Sesi Dewan (v3, versi sederhana dry-run) |
| `GET/POST /webhooks/whatsapp` | Kerangka webhook WhatsApp Business Platform |

Eksekusi penyedia yang **nyata** saat ini: `gmail:read`, `gmail:send`, `github:read`. Aksi lain yang lolos izin membalas `dry_run` secara eksplisit.

---

## 4. Pemetaan skema ke PRD Bab 10

PRD v1.7 mencantumkan **16 tabel** (13 inti v1.0 + `hub_theme_settings`, `hub_mascot_settings`, `custom_themes`). Semua dibuat di `migrations/001_init.sql` dengan nama & kolom sesuai PRD, plus:

| Tambahan | Alasan |
|---|---|
| Tabel `handoff_packages` | Bab 9.3 mewajibkan paket konteks **terenkripsi & kedaluwarsa 24 jam**, tetapi tidak menamai tabelnya. |
| `agent_slots.failover_mode`, `failover_target_id` | Bab 9.2: kebijakan failover per slot (bawaan "tanya dulu"; otomatis hanya opt-in). |
| `agent_slots.voice_lang/voice_name/voice_auto_speak` | Kolom `voice_*` per slot dari FR-30. |
| `approvals.decided_at` | Cap waktu keputusan untuk audit Pusat Persetujuan. |
| `council_sessions.slot_ids` sebagai `jsonb` | PRD menyebut "array"; jsonb dipilih agar portabel antar-backend. |
| Trigger `enforce_slot_limit` (blok `[pg-only]`) | Penegakan ke-2 batas 10 slot aktif (Bab 10.1); pertahanan utama adalah pemeriksaan transaksional di service (`SELECT ... FOR UPDATE` pada baris Hub). |

`migrations/002_rls_optional.sql` berisi RLS Bab 10.1 dalam keadaan **tidak aktif** — baca komentarnya sebelum mengaktifkan.

## 5. Menambah konektor baru (registry terbuka, keputusan Q5)

1. Tambahkan entri di `src/registry.js`: `id`, `name`, `oauth`, `scopes`, `actions`, ikon resmi (FR-28).
2. Bila jenis OAuth-nya Google/GitHub → langsung berfungsi (`oauth_implemented: true`). Jenis baru (Spotify/Meta/dll.): tambahkan cabang di `src/oauth.js` (`buildAuthUrl`, `exchangeCode`, refresh bila ada).
3. Tambahkan cabang eksekusi nyata di `callProvider()` pada `src/broker.js` bila aksinya akan dieksekusi; tanpa itu aksi membalas `dry_run` secara jujur.
4. Tidak ada perubahan inti Broker/izin/audit — matriks izin & vault berlaku otomatis.

## 6. Menjalankan lokal

```bash
npm install
cp .env.example .env   # isi seperlunya; semua boleh kosong untuk uji lokal
npm start              # tanpa DATABASE_URL → mode pg-mem (data hilang saat restart)
npm test               # uji asap: 44 pemeriksaan alur utama
```

Mode pg-mem hanya untuk uji lokal — blok SQL `[pg-only]` (ekstensi + trigger) dilewati di mode ini; pemeriksaan batas slot di service tetap aktif penuh.
