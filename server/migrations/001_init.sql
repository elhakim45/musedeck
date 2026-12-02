-- =====================================================================
-- MuseDeck — Migrasi 001: Skema inti
-- Sesuai PRD MuseDeck v1.7, Bab 10 (Model Data & Skema Database).
--
-- Pemetaan: PRD mencantumkan 16 tabel (13 tabel inti v1.0 + hub_theme_settings,
-- hub_mascot_settings, custom_themes dari FR-25/FR-27/FR-31). Semua dibuat di
-- sini, ditambah SATU tabel tambahan di luar daftar PRD:
--   handoff_packages — tempat menyimpan paket konteks failover TERENKRIPSI
--   (PRD Bab 9.3 mewajibkan paket terenkripsi & kedaluwarsa 24 jam, tetapi
--   tidak menamai tabelnya).
-- Kolom tambahan yang ditandai [tambahan] adalah perpanjangan terdokumentasi:
--   agent_slots.failover_mode / failover_target_id — kebijakan failover per
--   slot (PRD Bab 9.2: default "tanya dulu", otomatis hanya opt-in per slot).
--
-- Blok bertanda [pg-only] hanya dijalankan di PostgreSQL sungguhan
-- (runner migrasi melewatinya pada backend fallback pg-mem untuk uji lokal).
-- ID dibuat oleh aplikasi (crypto.randomUUID), bukan default database,
-- agar migrasi identik di semua backend.
-- =====================================================================

-- [pg-only]
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
-- [/pg-only]

CREATE TABLE IF NOT EXISTS hubs (
  id              uuid PRIMARY KEY,
  owner_id        text NOT NULL,
  name            text NOT NULL DEFAULT 'Hub Saya',
  default_slot_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_slots (
  id                uuid PRIMARY KEY,
  hub_id            uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  name              text NOT NULL,
  avatar            text,
  color             text,
  persona_prompt    text,
  memory_mode       text NOT NULL DEFAULT 'private',   -- private / shared_read / shared_full
  status            text NOT NULL DEFAULT 'active',    -- active / archived / limited
  quota_state       text NOT NULL DEFAULT 'ok',        -- ok / limited / unknown
  quota_reset_at    timestamptz,
  position          int  NOT NULL DEFAULT 1,           -- 1..10
  voice_lang        text NOT NULL DEFAULT 'id-ID',     -- voice_* per slot (FR-30)
  voice_name        text,
  voice_auto_speak  boolean NOT NULL DEFAULT true,
  failover_mode     text NOT NULL DEFAULT 'ask',       -- [tambahan] ask / auto (PRD 9.2, Q2)
  failover_target_id uuid,                             -- [tambahan] slot cadangan pilihan pemilik
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_slots_hub ON agent_slots(hub_id, status);

CREATE TABLE IF NOT EXISTS conversations (
  id                uuid PRIMARY KEY,
  hub_id            uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  slot_id           uuid NOT NULL REFERENCES agent_slots(id) ON DELETE CASCADE,
  channel           text NOT NULL DEFAULT 'app',       -- app / whatsapp / widget / council
  title             text,
  continued_from_id uuid,                              -- tautan failover (PRD Bab 10)
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_conv_hub ON conversations(hub_id, slot_id);

CREATE TABLE IF NOT EXISTS messages (
  id              uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  hub_id          uuid NOT NULL,
  slot_id         uuid,
  role            text NOT NULL,                       -- user / assistant / system
  content         text NOT NULL DEFAULT '',
  attachments     jsonb NOT NULL DEFAULT '[]'::jsonb,
  token_usage     int  NOT NULL DEFAULT 0,
  input_mode      text NOT NULL DEFAULT 'typed',       -- typed / dictated / voice
  audio_ref       text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS memories (
  id                     uuid PRIMARY KEY,
  hub_id                 uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  slot_id                uuid REFERENCES agent_slots(id) ON DELETE CASCADE,
  kind                   text NOT NULL DEFAULT 'fact', -- fact / preference / commitment
  content                text NOT NULL,
  embedding              vector(1536),
  source_conversation_id uuid,
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS connectors (
  id               uuid PRIMARY KEY,
  hub_id           uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  provider         text NOT NULL,                      -- gmail / github / drive / ...
  account_label    text,
  scopes           jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           text NOT NULL DEFAULT 'disconnected', -- connected / disconnected / error
  icon_source      text,                               -- ikon resmi (FR-28)
  icon_variants    jsonb NOT NULL DEFAULT '{}'::jsonb,
  icon_verified_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
  -- TANPA kolom token (PRD Bab 10): token hanya di connector_secrets.
);
CREATE INDEX IF NOT EXISTS idx_conn_hub ON connectors(hub_id, provider);

CREATE TABLE IF NOT EXISTS connector_secrets (
  connector_id uuid PRIMARY KEY REFERENCES connectors(id) ON DELETE CASCADE,
  ciphertext   text NOT NULL,        -- AES-256-GCM: base64(authTag || ciphertext) dari JSON token
  nonce        text NOT NULL,        -- base64 IV 12 byte
  key_version  int  NOT NULL DEFAULT 1,
  expires_at   timestamptz,          -- kedaluwarsa access token (refresh token di dalam ciphertext)
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS connector_permissions (
  id           uuid PRIMARY KEY,
  connector_id uuid NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  slot_id      uuid NOT NULL REFERENCES agent_slots(id) ON DELETE CASCADE,
  action       text NOT NULL,
  policy       text NOT NULL DEFAULT 'deny',  -- deny / allow / require_approval / allow_with_limit
  limit_value  int,
  UNIQUE (connector_id, slot_id, action)
);

CREATE TABLE IF NOT EXISTS approvals (
  id              uuid PRIMARY KEY,
  hub_id          uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  slot_id         uuid REFERENCES agent_slots(id) ON DELETE SET NULL,
  connector_id    uuid REFERENCES connectors(id) ON DELETE SET NULL,
  action          text NOT NULL,
  params_redacted jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'pending',  -- pending / approved / rejected / expired
  expires_at      timestamptz,
  decided_by      text,
  decided_at      timestamptz,                      -- [tambahan] cap waktu keputusan
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_appr_hub ON approvals(hub_id, status);

CREATE TABLE IF NOT EXISTS audit_logs (
  id              uuid PRIMARY KEY,
  hub_id          uuid,
  slot_id         uuid,
  connector_id    uuid,
  action          text NOT NULL,
  status          text NOT NULL,                    -- success / denied / error / info
  duration_ms     int,
  correlation_id  text,
  params_redacted jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
  -- Append-only untuk role aplikasi (PRD Bab 10.1): tidak ada endpoint ubah/hapus.
);
CREATE INDEX IF NOT EXISTS idx_audit_hub ON audit_logs(hub_id, created_at);

CREATE TABLE IF NOT EXISTS channel_bindings (
  id          uuid PRIMARY KEY,
  hub_id      uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  channel     text NOT NULL,                        -- whatsapp / widget
  external_id text NOT NULL,                        -- nomor WhatsApp / ID utas / instance widget
  slot_id     uuid REFERENCES agent_slots(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hub_id, channel, external_id)
);

CREATE TABLE IF NOT EXISTS jobs_queue (
  id         uuid PRIMARY KEY,
  hub_id     uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  slot_id    uuid REFERENCES agent_slots(id) ON DELETE SET NULL,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_after  timestamptz NOT NULL DEFAULT now(),
  attempts   int NOT NULL DEFAULT 0,
  status     text NOT NULL DEFAULT 'queued',        -- queued / running / done / dead
  result_ref text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS council_sessions (
  id                  uuid PRIMARY KEY,
  hub_id              uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  question            text NOT NULL,
  slot_ids            jsonb NOT NULL DEFAULT '[]'::jsonb,  -- PRD: array; disimpan jsonb agar portabel
  summarizer_slot_id  uuid,
  consensus           text,
  dissent             text,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hub_theme_settings (
  id              uuid PRIMARY KEY,
  hub_id          uuid NOT NULL UNIQUE REFERENCES hubs(id) ON DELETE CASCADE,
  theme_id        text,
  mode            text NOT NULL DEFAULT 'system',   -- system / light / dark
  custom_theme_id uuid,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hub_mascot_settings (
  id              uuid PRIMARY KEY,
  hub_id          uuid NOT NULL UNIQUE REFERENCES hubs(id) ON DELETE CASCADE,
  selected_robot  text NOT NULL DEFAULT 'robot_02', -- robot_01..robot_06; bawaan robot_02 Retro (FR-31)
  enabled         boolean NOT NULL DEFAULT true,
  caption_enabled boolean NOT NULL DEFAULT true,
  tap_enabled     boolean NOT NULL DEFAULT true,
  drag_enabled    boolean NOT NULL DEFAULT true,
  float_x         numeric,                          -- posisi melayang terakhir, 0..1
  float_y         numeric,
  reduced_motion  boolean NOT NULL DEFAULT false,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS custom_themes (
  id              uuid PRIMARY KEY,
  hub_id          uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  name            text NOT NULL,
  tokens          jsonb NOT NULL DEFAULT '{}'::jsonb,
  contrast_passed boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- [tambahan di luar 16 tabel PRD] Paket konteks failover terenkripsi (PRD Bab 9.3).
CREATE TABLE IF NOT EXISTS handoff_packages (
  id                  uuid PRIMARY KEY,
  hub_id              uuid NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  from_slot_id        uuid,
  to_slot_id          uuid,
  from_conversation_id uuid,
  new_conversation_id uuid,
  ciphertext          text NOT NULL,   -- AES-256-GCM atas JSON paket konteks
  nonce               text NOT NULL,
  key_version         int  NOT NULL DEFAULT 1,
  expires_at          timestamptz NOT NULL,  -- kedaluwarsa 24 jam (PRD 9.3)
  consumed_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- [pg-only]
-- Penegakan batas 10 slot aktif per Hub di level database (PRD Bab 10.1).
-- Pemeriksaan transaksional di service adalah pertahanan utama; trigger ini
-- pertahanan kedua untuk PostgreSQL sungguhan.
CREATE OR REPLACE FUNCTION enforce_slot_limit() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'active' AND (
    SELECT count(*) FROM agent_slots
    WHERE hub_id = NEW.hub_id AND status = 'active' AND id <> NEW.id
  ) >= 10 THEN
    RAISE EXCEPTION 'SLOT_LIMIT_REACHED' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_slot_limit ON agent_slots;
CREATE TRIGGER trg_slot_limit
  BEFORE INSERT OR UPDATE OF status ON agent_slots
  FOR EACH ROW EXECUTE FUNCTION enforce_slot_limit();
-- [/pg-only]
