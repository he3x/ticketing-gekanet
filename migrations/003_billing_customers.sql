-- =============================================================================
-- Migration 003 — Billing sources + customers (integrasi eBilling, Tahap 1)
-- Lihat docs/integrasi-ebilling.md
-- Run against your PostgreSQL database. Safe to run multiple times
-- (uses IF NOT EXISTS / IF EXISTS guards).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. billing_sources — satu baris per aplikasi billing (GEKA, GECONNECT, ...)
--    Password disimpan terenkripsi AES-256-GCM (services/billing-crypto.js),
--    kunci dari env BILLING_SECRET_KEY di server, tidak di database/repo.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing_sources (
    id                  BIGSERIAL    NOT NULL,
    tag                 VARCHAR(50)  NOT NULL,
    account             VARCHAR(50)  NOT NULL,
    username            VARCHAR(100) NOT NULL,
    password_encrypted  TEXT         NOT NULL,
    is_active           BOOLEAN      NOT NULL DEFAULT TRUE,
    customer_count      INTEGER      NULL DEFAULT NULL,  -- total sinkron terakhir
    last_checked_at     TIMESTAMPTZ  NULL DEFAULT NULL,  -- cek total harian terakhir
    last_synced_at      TIMESTAMPTZ  NULL DEFAULT NULL,  -- export+sinkron terakhir
    last_sync_status    VARCHAR(20)  NULL DEFAULT NULL,  -- ok / skipped / error
    last_sync_message   TEXT         NULL DEFAULT NULL,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (id),
    CONSTRAINT uq_billing_sources_tag UNIQUE (tag)
);

-- Trigger: keep updated_at current (fungsi set_updated_at dari schema.sql)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'set_updated_at')
       AND NOT EXISTS (
           SELECT 1 FROM pg_trigger
           WHERE tgname = 'trg_billing_sources_updated_at'
             AND tgrelid = 'billing_sources'::regclass
       ) THEN
        CREATE TRIGGER trg_billing_sources_updated_at
            BEFORE UPDATE ON billing_sources
            FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 2. customers — salinan lokal data pelanggan dari export eBilling.
--    Hanya kolom operasional (allowlist parser); kolom password/secret/KTP/
--    link pembayaran dari file export TIDAK PERNAH masuk ke tabel ini.
--    Kunci unik: (billing_source_id, ebilling_id) karena "ID Pelanggan"
--    (customer_code) tidak unik sempurna di eBilling.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customers (
    id                  BIGSERIAL    NOT NULL,
    billing_source_id   BIGINT       NOT NULL,
    ebilling_id         BIGINT       NOT NULL,  -- kolom "ID" internal eBilling
    customer_code       VARCHAR(50)  NULL DEFAULT NULL,  -- "ID Pelanggan"
    name                VARCHAR(255) NOT NULL,
    phone               VARCHAR(50)  NULL DEFAULT NULL,
    phone2              VARCHAR(50)  NULL DEFAULT NULL,
    address             TEXT         NULL DEFAULT NULL,
    package_name        VARCHAR(255) NULL DEFAULT NULL,  -- Nama Langganan
    subscription_status VARCHAR(20)  NULL DEFAULT NULL,  -- On / Off
    router_name         VARCHAR(255) NULL DEFAULT NULL,
    location_name       VARCHAR(255) NULL DEFAULT NULL,
    coordinates         VARCHAR(100) NULL DEFAULT NULL,  -- Titik Koordinat Lokasi
    registered_at       DATE         NULL DEFAULT NULL,
    last_payment_at     TIMESTAMPTZ  NULL DEFAULT NULL,
    synced_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (id),
    CONSTRAINT uq_customers_source_ebilling UNIQUE (billing_source_id, ebilling_id),
    CONSTRAINT fk_customers_billing_source FOREIGN KEY (billing_source_id)
        REFERENCES billing_sources (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_customers_name   ON customers (LOWER(name));
CREATE INDEX IF NOT EXISTS idx_customers_phone  ON customers (phone);
CREATE INDEX IF NOT EXISTS idx_customers_code   ON customers (customer_code);
CREATE INDEX IF NOT EXISTS idx_customers_source ON customers (billing_source_id);

-- -----------------------------------------------------------------------------
-- 3. tickets.customer_id + tickets.billing_tag (opsional)
--    customer_name/address/phone lama tetap dipertahankan sebagai snapshot
--    dan agar tiket manual tanpa pelanggan billing tetap bisa dibuat.
--    billing_tag disimpan sebagai teks snapshot (GEKA/GECONNECT/...) agar
--    riwayat tetap terbaca walau billing source dihapus/diganti tag-nya.
-- -----------------------------------------------------------------------------
ALTER TABLE tickets
    ADD COLUMN IF NOT EXISTS customer_id BIGINT NULL DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS billing_tag VARCHAR(50) NULL DEFAULT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'fk_tickets_customer'
    ) THEN
        ALTER TABLE tickets
            ADD CONSTRAINT fk_tickets_customer FOREIGN KEY (customer_id)
            REFERENCES customers (id) ON DELETE SET NULL;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_tickets_customer_id ON tickets (customer_id);
CREATE INDEX IF NOT EXISTS idx_tickets_billing_tag ON tickets (billing_tag);

-- =============================================================================
-- Verification queries
-- =============================================================================
-- SELECT table_name FROM information_schema.tables
-- WHERE table_name IN ('billing_sources', 'customers');
-- SELECT column_name FROM information_schema.columns
-- WHERE table_name = 'tickets' AND column_name IN ('customer_id', 'billing_tag');
