import { hubMode } from "./hub";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { logger } from "./logger";

/**
 * MRB hub only (HUB_MODE=mrb): load the MRB tenant, framework v2.1 and brand at start-up, so a fresh
 * hub database is ready without anyone calling the seed endpoint by hand. Idempotent, so it runs on
 * every boot and only fills in what is missing. It loads the practice credential catalogue only when
 * MRB_HUB_CATALOGUE=1, because which credentials MRB offers is MRB's decision. Set
 * MRB_HUB_AUTOSETUP=0 to switch it off. Never throws, never blocks boot.
 */
export async function autoSetupHub(): Promise<void> {
  if (hubMode() !== "mrb") return;
  if ((process.env.MRB_HUB_AUTOSETUP ?? "").trim() === "0") return;
  try {
    // The MRB administrator role and the "pending" sign-up status are added to the database types here,
    // so the hub needs no manual migration. ADD VALUE IF NOT EXISTS is safe to repeat on every boot.
    await db.execute(sql`ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'mrb_admin'`);
    await db.execute(sql`ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'mrb_programme_lead'`);
    await db.execute(sql`ALTER TYPE user_status ADD VALUE IF NOT EXISTS 'pending'`);
    // Loaded lazily so ordinary Praxis boots never touch the MRB provisioning code path.
    const { provisionMrbHubTenant } = await import("../routes/platform");
    // MRB_HUB_CATALOGUE=1 also loads the six published practice credentials, once MRB has agreed
    // which credentials its candidates work towards. Off by default.
    const includeCatalogue = (process.env.MRB_HUB_CATALOGUE ?? "").trim() === "1";
    const r = await provisionMrbHubTenant({ includeCatalogue });
    logger.info({ partnerId: r.partnerId, customDomain: r.customDomain, framework: r.framework, includeCatalogue }, "hub: MRB tenant, framework and brand ensured");
  } catch (err) {
    logger.error({ err }, "hub: MRB auto-setup failed; run POST /api/platform/seed-mrb-hub by hand");
  }
  // One account per email. The sign-up and add-person checks alone let a double-tapped Join button
  // create two accounts for one person; the database now refuses the second one.
  try {
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (lower(email))`);
  } catch (err) {
    logger.error({ err }, "hub: could not enforce one account per email (are there duplicate emails?)");
  }
}
