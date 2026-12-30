/**
 * api/v1/routes/customers.ts
 * ==========================
 * Pencarian pelanggan hasil sinkron eBilling (autocomplete form tiket) dan
 * riwayat tiket per pelanggan. Lihat docs/integrasi-ebilling.md (§6.1).
 *
 * Endpoints (semua requireAuth):
 *   GET /api/v1/customers/search?q=<teks>&tag=<TAG>&limit=10
 *   GET /api/v1/customers/:id/history
 */

import { Router, Response } from "express";
import { requireAuth, AuthRequest } from "../middleware/auth.js";

// @ts-ignore
import db from "../../../database.js";

const router = Router();

const ok = (res: Response, data: unknown) =>
  res.json({ status: "success", data });

const fail = (res: Response, status: number, message: string) =>
  res.status(status).json({ status: "error", message });

/** Normalisasi awalan nomor telepon untuk pencarian: 08… → 628…, +62 → 62. */
function normalizePhoneQuery(q: string): string {
  const digits = q.replace(/\D/g, "");
  if (digits.startsWith("0")) return "62" + digits.slice(1);
  return digits;
}

function mapCustomer(row: any): any {
  return {
    id: row.id,
    customerCode: row.customer_code,
    name: row.name,
    phone: row.phone,
    phone2: row.phone2,
    address: row.address,
    packageName: row.package_name,
    subscriptionStatus: row.subscription_status,
    routerName: row.router_name,
    locationName: row.location_name,
    coordinates: row.coordinates,
    billingTag: row.billing_tag,
    syncedAt: row.synced_at,
  };
}

// ─── GET /api/v1/customers/search ─────────────────────────────────────────────
router.get("/search", requireAuth, async (req: AuthRequest, res: Response) => {
  const q = String(req.query.q ?? "").trim();
  if (q.length < 2) {
    ok(res, []);
    return;
  }
  const limit = Math.min(25, Math.max(1, parseInt(String(req.query.limit ?? "10"), 10) || 10));
  const tag = req.query.tag ? String(req.query.tag).trim().toUpperCase() : null;
  const phoneQ = normalizePhoneQuery(q);
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;

  const params: unknown[] = [like, q, phoneQ ? `${phoneQ}%` : null, limit];
  let tagClause = "";
  if (tag) {
    params.push(tag);
    tagClause = `AND bs.tag = $${params.length}`;
  }

  try {
    const rows = await db.query(
      `SELECT c.id, c.customer_code, c.name, c.phone, c.phone2, c.address,
              c.package_name, c.subscription_status, c.router_name,
              c.location_name, c.coordinates, c.synced_at,
              bs.tag AS billing_tag
       FROM customers c
       JOIN billing_sources bs ON bs.id = c.billing_source_id
       WHERE (
              c.name ILIKE $1
              OR c.customer_code ILIKE $1
              OR c.customer_code = $2
              OR ($3::text IS NOT NULL AND c.phone LIKE $3)
            )
         ${tagClause}
       ORDER BY
         (c.subscription_status = 'On') DESC,
         (LOWER(c.name) LIKE LOWER($2) || '%') DESC,
         c.name ASC
       LIMIT $4`,
      params
    );
    ok(res, rows.map(mapCustomer));
  } catch (err) {
    console.error("[API] GET /customers/search error:", err);
    fail(res, 500, "Failed to search customers.");
  }
});

// ─── GET /api/v1/customers/:id/history ────────────────────────────────────────
router.get("/:id/history", requireAuth, async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  try {
    const custRows = await db.query(
      `SELECT c.id, c.customer_code, c.name, c.phone, c.phone2, c.address,
              c.package_name, c.subscription_status, c.router_name,
              c.location_name, c.coordinates, c.synced_at,
              bs.tag AS billing_tag
       FROM customers c
       JOIN billing_sources bs ON bs.id = c.billing_source_id
       WHERE c.id = $1`,
      [id]
    );
    if (!custRows.length) {
      fail(res, 404, `Customer ${id} not found.`);
      return;
    }

    const summaryRows = await db.query(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE type = 'maintenance')  AS maintenance,
           COUNT(*) FILTER (WHERE type = 'installation') AS installation,
           COUNT(*) FILTER (WHERE type = 'dismantle')    AS dismantle,
           COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days') AS last30,
           COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '90 days') AS last90,
           COUNT(*) FILTER (WHERE status IN ('open','in-progress')) AS active,
           MAX(created_at) AS last_ticket_at
         FROM tickets WHERE customer_id = $1`,
        [id]
      );
    const recentRows = await db.query(
        `SELECT id, external_id, type, status, issue, package_name,
                billing_tag, created_at, completed_at
         FROM tickets WHERE customer_id = $1
         ORDER BY created_at DESC LIMIT 10`,
        [id]
      );

    const s = summaryRows[0] ?? {};
    const num = (v: unknown) => parseInt(String(v ?? "0"), 10) || 0;
    ok(res, {
      customer: mapCustomer(custRows[0]),
      totalTickets: num(s.total),
      byType: {
        maintenance: num(s.maintenance),
        installation: num(s.installation),
        dismantle: num(s.dismantle),
      },
      last30Days: num(s.last30),
      last90Days: num(s.last90),
      activeTickets: num(s.active),
      lastTicketAt: s.last_ticket_at ?? null,
      recentTickets: recentRows.map((r: any) => ({
        id: r.id,
        externalId: r.external_id,
        type: r.type,
        status: r.status,
        issue: r.issue,
        package: r.package_name,
        billingTag: r.billing_tag,
        createdAt: r.created_at,
        completedAt: r.completed_at,
      })),
    });
  } catch (err) {
    console.error("[API] GET /customers/:id/history error:", err);
    fail(res, 500, "Failed to fetch customer history.");
  }
});

export default router;
