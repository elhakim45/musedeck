# MuseDeck

Hub multi-agen Muse AI dalam satu aplikasi Android: maksimal **10 slot agen**,
**Connector Broker** bersama (konektor dipasang sekali, dipakai semua agen),
**Agent Router & Failover kuota**, Pusat Persetujuan, kanal WhatsApp & widget,
tema tampilan, dan maskot **Robot 02 Retro**.

- **appId:** `com.elhakim45.musedeck`
- **Spesifikasi:** PRD + Desain Teknis MuseDeck v1.7
- **Unduh APK:** lihat tab **Releases** repo ini (`MuseDeck-v0.1.0.apk`)

## Status Tahap 1 (v0.1.0)

Antarmuka lengkap + **simulasi lokal di perangkat**:

- 5 layar: Beranda (grid 10 slot + kuota + Router & Failover + arsip), Chat
  bersih ala Muse AI (ganti agen + Mode Dewan), Connector Broker (9 konektor
  berikon resmi + matriks izin), Pusat Persetujuan (setujui = tereksekusi),
  Lainnya (gateway WhatsApp `/agen N`, 3 widget, Pengaturan).
- 10 tema warna (5 terang + 5 malam) berlaku ke seluruh aplikasi.
- Maskot Robot 02 Retro (6 pilihan desain di Pengaturan): melayang kecil,
  bisa **digeser**, ekspresi mengikuti keadaan, keterangan kegiatan
  bertransisi di bawah robot. Tanpa panggung besar, tanpa kalimat petunjuk.
- Mikrofon di semua kolom pesan: **ketuk sekali** = rekam/dikte (ketuk lagi
  berhenti); **tekan lama ±0,4 detik + geser ke atas** = Mode Ngobrol dua
  arah; **ketuk sekali saat aktif** = mati. Suara agen memakai TTS bawaan
  Bahasa Indonesia (bukan ElevenLabs).
- Pilihan tema, robot, mode failover, dan antrean persetujuan tersimpan
  lokal (`localStorage`).

**Keterbatasan Tahap 1:** balasan chat adalah simulasi lokal (contoh seperti
prototipe) — belum terhubung ke server Muse/Broker sungguhan. Koneksi
server Muse, Connector Broker, dan WhatsApp Gateway nyata adalah **Tahap 2**
sesuai PRD. Dikte suara di WebView Android bergantung dukungan perangkat;
bila tidak tersedia, aplikasi memakai simulasi dikte berlabel jelas.

## Pengembangan

```bash
npm install
npx cap add android   # folder android/ dibuat saat build, tidak disimpan di repo
python3 scripts/patch-manifest.py
npx cap sync android
npm run apk           # APK debug di android/app/build/outputs/apk/debug/
```

Build otomatis: setiap push ke `main` menjalankan GitHub Actions
(`.github/workflows/android.yml`) yang membangun APK debug dan
menerbitkannya sebagai GitHub Release `v<APP_VERSION>`
(versi dibaca dari `APP_VERSION` di `www/index.html`).
