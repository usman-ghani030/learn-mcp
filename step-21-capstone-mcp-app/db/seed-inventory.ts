import path from "node:path";
import { Client } from "pg";
import { loadDatabaseUrl } from "./migrate.js";

interface SeedProfile {
  orgId: string;
  suppliers: Array<{ id: string; name: string; email: string; lead: number; terms: string }>;
  items: Array<{
    sku: string;
    name: string;
    cat: string;
    sup: string;
    cost: number;
    qty: number;
    reorderPt: number;
    reorderQty: number;
    desc: string;
  }>;
  pos: Array<{ id: string; sup: string; status: string; total: number; sku: string; qty: number; cost: number; notes: string }>;
}

function buildSeedProfile(orgId: string, variant: "alpha" | "beta"): SeedProfile {
  if (variant === "beta") {
    return {
      orgId,
      suppliers: [
        { id: "sup_b1", name: "Sindh MedPack Wholesale", email: "orders@medpack.test", lead: 4, terms: "Net 30" },
        { id: "sup_b2", name: "Indus Vial Supply", email: "dispatch@indusvial.test", lead: 6, terms: "Net 15" },
      ],
      items: [
        { sku: "SKU-B101", name: "Sterile Vial Tray 50pc", cat: "Labware", sup: "sup_b1", cost: 2400, qty: 6, reorderPt: 15, reorderQty: 40, desc: "Autoclavable sterile glass vial storage tray" },
        { sku: "SKU-B102", name: "Thermal Data Logger Probe", cat: "Sensors", sup: "sup_b2", cost: 4800, qty: 42, reorderPt: 10, reorderQty: 25, desc: "USB-C calibrated temperature logger for pharmacy crates" },
      ],
      pos: [
        { id: "po_b201", sup: "sup_b1", status: "sent", total: 96000, sku: "SKU-B101", qty: 40, cost: 2400, notes: "Routine sterile tray restock" },
      ],
    };
  }

  return {
    orgId,
    suppliers: [
      { id: "sup_01", name: "Punjab Cold-Chain Co.", email: "supply@punjabcold.test", lead: 5, terms: "Net 30" },
      { id: "sup_02", name: "Northern Packaging Mills", email: "orders@northpack.test", lead: 3, terms: "Net 30" },
      { id: "sup_03", name: "Alpine ThermoTech", email: "sales@alpinethermo.test", lead: 7, terms: "Net 45" },
    ],
    items: [
      { sku: "SKU-101", name: "Insulated Gel Pack 500ml", cat: "Cold-Chain", sup: "sup_01", cost: 450, qty: 8, reorderPt: 25, reorderQty: 100, desc: "Reusable food-grade phase-change cold-chain gel pack" },
      { sku: "SKU-102", name: "EPS Cooler Box 24L", cat: "Cold-Chain", sup: "sup_01", cost: 1850, qty: 14, reorderPt: 20, reorderQty: 50, desc: "Thick-wall insulated shipping cooler for 48-hour transit" },
      { sku: "SKU-103", name: "Double-Wall Shipping Carton M", cat: "Packaging", sup: "sup_02", cost: 320, qty: 140, reorderPt: 40, reorderQty: 200, desc: "Heavy corrugated export shipping box medium size" },
      { sku: "SKU-104", name: "Tamper-Evident Pallet Seal", cat: "Security", sup: "sup_02", cost: 150, qty: 9, reorderPt: 30, reorderQty: 150, desc: "Numbered polypropylene security seal for warehouse pallets" },
      { sku: "SKU-105", name: "Digital Fridge Alarm Sensor", cat: "Sensors", sup: "sup_03", cost: 6500, qty: 18, reorderPt: 8, reorderQty: 15, desc: "Wireless high-low temperature telemetry probe for cold rooms" },
      { sku: "SKU-106", name: "Thermal Foil Pallet Liner", cat: "Cold-Chain", sup: "sup_03", cost: 4200, qty: 4, reorderPt: 10, reorderQty: 25, desc: "Reflective radiant barrier cover for full pallet air freight" },
    ],
    pos: [
      { id: "po_1001", sup: "sup_01", status: "sent", total: 45000, sku: "SKU-101", qty: 100, cost: 450, notes: "Replenish low gel pack inventory before summer peak" },
      { id: "po_1002", sup: "sup_03", status: "pending_approval", total: 105000, sku: "SKU-106", qty: 25, cost: 4200, notes: "Manager approval needed for >$1,000 pallet liner order" },
      { id: "po_1003", sup: "sup_02", status: "received", total: 64000, sku: "SKU-103", qty: 200, cost: 320, notes: "Delivered and stocked in bay B2" },
    ],
  };
}

export async function seedInventoryOrg(
  connectionString: string,
  orgId: string,
  variant: "alpha" | "beta" = "alpha",
): Promise<void> {
  const profile = buildSeedProfile(orgId, variant);
  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

    for (const s of profile.suppliers) {
      await client.query(
        `INSERT INTO public.suppliers (org_id, supplier_id, name, email, lead_time_days, payment_terms)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, supplier_id) DO NOTHING`,
        [orgId, s.id, s.name, s.email, s.lead, s.terms],
      );
    }

    for (const i of profile.items) {
      await client.query(
        `INSERT INTO public.inventory_items
           (org_id, sku, name, category, supplier_id, unit_cost_cents, qty_on_hand, reorder_point, reorder_qty, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (org_id, sku) DO NOTHING`,
        [orgId, i.sku, i.name, i.cat, i.sup, i.cost, i.qty, i.reorderPt, i.reorderQty, i.desc],
      );
    }

    for (const po of profile.pos) {
      await client.query(
        `INSERT INTO public.purchase_orders
           (org_id, po_id, supplier_id, status, total_cents, expected_date, notes, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5, CURRENT_DATE + 5, $6, 'seed_user')
         ON CONFLICT (org_id, po_id) DO NOTHING`,
        [orgId, po.id, po.sup, po.status, po.total, po.notes],
      );
      await client.query(
        `INSERT INTO public.purchase_order_lines (org_id, po_id, sku, quantity, unit_cost_cents)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, po_id, sku) DO NOTHING`,
        [orgId, po.id, po.sku, po.qty, po.cost],
      );
    }

    await client.query("COMMIT");
    console.log(`Seeded Stockroom Inventory (${variant}) for org '${orgId}'.`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCli) {
  const url = loadDatabaseUrl();
  const arg = process.argv[2]?.trim();
  const run = async () => {
    await seedInventoryOrg(url, "org_inv_alpha", "alpha");
    await seedInventoryOrg(url, "org_inv_beta", "beta");
    if (arg && arg !== "org_inv_alpha" && arg !== "org_inv_beta") {
      await seedInventoryOrg(url, arg, "alpha");
    }
  };
  run().catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
}
