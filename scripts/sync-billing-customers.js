#!/usr/bin/env node
/**
 * scripts/sync-billing-customers.js
 * =================================
 * Sinkronisasi pelanggan eBilling → tabel customers (Tahap 1).
 * Lihat docs/integrasi-ebilling.md (§5).
 *
 * Pemakaian:
 *   node scripts/sync-billing-customers.js
 *       Cek harian semua billing aktif: login, baca total pelanggan;
 *       export+sinkron HANYA bila total berbeda dari sinkron terakhir.
 *   node scripts/sync-billing-customers.js --force
 *       Export+sinkron walau total sama.
 *   node scripts/sync-billing-customers.js --tag GEKA
 *       Hanya billing dengan tag tersebut.
 *   node scripts/sync-billing-customers.js --file export.xls --tag GEKA
 *       Sinkron manual dari file export lokal (pengujian / tahap awal).
 *       File TIDAK dihapus (milik admin); file hasil unduhan program
 *       tidak pernah disimpan ke disk.
 *
 * Jadwalkan sekali sehari, mis. cron: 0 2 * * *  cd /path/ticketing && npm run sync:billing
 *
 * Butuh DB_DRIVER=pg (upsert ON CONFLICT) dan BILLING_SECRET_KEY di .env.
 * Log hanya berisi angka/status — tidak pernah data pelanggan.
 */

import fs from "fs";
import db from "../database.js";
import { decryptPassword } from "../services/billing-crypto.js";
import {
  parseEbillingExport,
  checkCustomerCount,
  downloadExport,
} from "../services/ebilling-export.js";

const args = process.argv.slice(2);
const FORCE = args.includes("--force");
const argValue = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};
const ONLY_TAG = argValue("--tag");
const FILE_PATH = argValue("--file");

function log(tag, message) {
  console.log(`[sync-billing] [${tag}] ${message}`);
}

async function upsertCustomers(billingSourceId, customers) {
  const COLUMNS = [
    "billing_source_id", "ebilling_id", "customer_code", "name", "phone",
    "phone2", "address", "package_name", "subscription_status", "router_name",
    "location_name", "coordinates", "registered_at", "last_payment_at",
  ];
  const BATCH = 500;
  let upserted = 0;
  await db.transaction(async (q) => {
    for (let i = 0; i < customers.length; i += BATCH) {
      const batch = customers.slice(i, i + BATCH);
      const params = [];
      const rowsSql = batch.map((c) => {
        const row = [
          billingSourceId, c.ebillingId, c.customerCode, c.name, c.phone,
          c.phone2, c.address, c.packageName, c.subscriptionStatus,
          c.routerName, c.locationName, c.coordinates, c.registeredAt,
          c.lastPaymentAt,
        ];
        const placeholders = row.map((value) => {
          params.push(value);
          return `$${params.length}`;
        });
        return `(${placeholders.join(", ")}, NOW())`;
      });
      // Placeholder $n ditulis langsung; SQL tidak mengandung "?", jadi
      // konversi ? → $n di database.js tidak mengganggu.
      await q(
        `INSERT INTO customers (${COLUMNS.join(", ")}, synced_at)
         VALUES ${rowsSql.join(", ")}
         ON CONFLICT (billing_source_id, ebilling_id) DO UPDATE SET
           customer_code       = EXCLUDED.customer_code,
           name                = EXCLUDED.name,
           phone               = EXCLUDED.phone,
           phone2              = EXCLUDED.phone2,
           address             = EXCLUDED.address,
           package_name        = EXCLUDED.package_name,
           subscription_status = EXCLUDED.subscription_status,
           router_name         = EXCLUDED.router_name,
           location_name       = EXCLUDED.location_name,
           coordinates         = EXCLUDED.coordinates,
           registered_at       = EXCLUDED.registered_at,
           last_payment_at     = EXCLUDED.last_payment_at,
           synced_at           = NOW()`,
        params
      );
      upserted += batch.length;
    }
  });
  return upserted;
}

async function markSource(id, fields) {
  const sets = [];
  const params = [];
  for (const [column, value] of Object.entries(fields)) {
    sets.push(`${column} = ?`);
    params.push(value);
  }
  params.push(id);
  await db.query(`UPDATE billing_sources SET ${sets.join(", ")} WHERE id = ?`, params);
}

async function syncFromHtml(source, html, totalHint) {
  const { customers, stats } = parseEbillingExport(html);
  const upserted = await upsertCustomers(source.id, customers);
  await markSource(source.id, {
    customer_count: totalHint ?? stats.parsed,
    last_checked_at: new Date(),
    last_synced_at: new Date(),
    last_sync_status: "ok",
    last_sync_message:
      `Sinkron ${stats.parsed} pelanggan ` +
      `(total baris ${stats.totalRows}, gagal ${stats.failedRows}, ` +
      `duplikat ID Pelanggan ${stats.duplicateCustomerCodes}).`,
  });
  log(
    source.tag,
    `ok — ${upserted} pelanggan tersinkron ` +
      `(baris ${stats.totalRows}, gagal ${stats.failedRows}, ` +
      `duplikat ID Pelanggan ${stats.duplicateCustomerCodes}).`
  );
}

async function syncSource(source) {
  if (FILE_PATH) {
    const html = fs.readFileSync(FILE_PATH, "utf-8");
    await syncFromHtml(source, html, null);
    return;
  }

  const password = decryptPassword(source.password_encrypted);
  const { total, exportUrl, cookieHeader } = await checkCustomerCount({
    account: source.account,
    username: source.username,
    password,
  });

  if (!FORCE && source.customer_count !== null && Number(source.customer_count) === total) {
    await markSource(source.id, {
      last_checked_at: new Date(),
      last_sync_status: "skipped",
      last_sync_message: `Total pelanggan tidak berubah (${total}); export dilewati.`,
    });
    log(source.tag, `skipped — total pelanggan tidak berubah (${total}).`);
    return;
  }

  log(source.tag, `total ${total} (sebelumnya ${source.customer_count ?? "-"}); export…`);
  const html = await downloadExport(cookieHeader, exportUrl);
  // File mentah hanya di memori; tidak ditulis ke disk.
  await syncFromHtml(source, html, total);
}

async function main() {
  if ((process.env.DB_DRIVER || "mysql2").toLowerCase() !== "pg") {
    console.error(
      "[sync-billing] Tahap ini membutuhkan PostgreSQL (upsert ON CONFLICT). " +
        "Set DB_DRIVER=pg di .env, lalu jalankan migrations/003_billing_customers.sql."
    );
    process.exitCode = 1;
    return;
  }
  if (FILE_PATH && !ONLY_TAG) {
    console.error("[sync-billing] Mode --file membutuhkan --tag <TAG> billing tujuan.");
    process.exitCode = 1;
    return;
  }

  const sources = ONLY_TAG
    ? await db.query(
        "SELECT * FROM billing_sources WHERE is_active = TRUE AND tag = ?",
        [ONLY_TAG]
      )
    : await db.query("SELECT * FROM billing_sources WHERE is_active = TRUE ORDER BY tag");

  if (sources.length === 0) {
    console.error(
      ONLY_TAG
        ? `[sync-billing] Billing aktif dengan tag "${ONLY_TAG}" tidak ditemukan. ` +
            "Tambahkan dulu di Pengaturan (atau INSERT manual ke billing_sources)."
        : "[sync-billing] Belum ada billing aktif di billing_sources. " +
            "Tambahkan dulu di Pengaturan (atau INSERT manual ke billing_sources)."
    );
    process.exitCode = 1;
    return;
  }

  let failures = 0;
  for (const source of sources) {
    try {
      await syncSource(source);
    } catch (err) {
      failures += 1;
      const message = err && err.message ? err.message : String(err);
      console.error(`[sync-billing] [${source.tag}] error — ${message}`);
      try {
        await markSource(source.id, {
          last_checked_at: new Date(),
          last_sync_status: "error",
          last_sync_message: message.slice(0, 500),
        });
      } catch {
        // Pencatatan status gagal (mis. DB down); error utama sudah dilog.
      }
    }
  }

  if (typeof db.close === "function") await db.close().catch(() => {});
  if (failures > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[sync-billing] fatal — ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
});
