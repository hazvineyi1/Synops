import { pgTable, text, timestamp, pgEnum, boolean } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const userRoleEnum = pgEnum("user_role", [
  "super_admin",
  "partner_admin",
  "org_admin",
  "coach",
  "learner",
  // Instructional Design Hub tier (decision doc §3). Hub-only authoring role, off the
  // delivery chain. Enum value added additively via migration-role-instructional-designer.sql.
  "instructional_designer",
  // Funder / sponsor tier (decision doc §10.2). Read-only, aggregate outcomes scoped to
  // funded orgs/programs; sits ALONGSIDE the delivery chain, never inside it. Added via
  // migration-role-funder.sql.
  "funder",
  // MRB hub administrator. Added at boot in hub mode (lib/hubAutoSetup) and via migration-role-mrb-admin.sql.
  "mrb_admin",
  "mrb_programme_lead",
]);

export const coachPersonalityEnum = pgEnum("coach_personality", [
  "socratic_mentor",
  "drill_sergeant",
  "warm_encourager",
  "strategic_analyst",
]);

export const userStatusEnum = pgEnum("user_status", [
  // Created by an admin but has never set a password / signed in.
  "invited",
  "active",
  // Blocked from signing in. Existing sessions are revoked on suspend.
  "suspended",
  // Signed up through a join link and waiting for an MRB administrator to approve. Cannot sign in yet.
  "pending",
]);

export const usersTable = pgTable("users", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  /**
   * Legacy Clerk id. NULLABLE now: identity moved in-house (see schema/auth.ts).
   * Kept so existing rows survive the migration and can still be traced back to
   * their Clerk origin. New users are created without one.
   */
  clerkId: text("clerk_id").unique(),
  /**
   * scrypt hash, "salt:derived". Null for users who were invited but have not yet
   * set a password, and for legacy Clerk users until they reset.
   */
  passwordHash: text("password_hash"),
  // Set true when an admin issues a temporary password: the user is forced to choose a new one on
  // their next sign-in, and the flag is cleared once they do. Column healed in at boot.
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  status: userStatusEnum("status").notNull().default("active"),
  // Soft-lifecycle timestamps (kept OUTSIDE the status enum so we never have to migrate the enum).
  // archivedAt: hidden from the active roster but fully recoverable, all data retained.
  // deletedAt: soft delete - removed from lists and blocked from sign-in, restorable by an admin.
  archivedAt: timestamp("archived_at"),
  deletedAt: timestamp("deleted_at"),
  lastLoginAt: timestamp("last_login_at"),
  email: text("email").notNull(),
  firstName: text("first_name"),
  lastName: text("last_name"),
  avatarUrl: text("avatar_url"),
  role: userRoleEnum("role").notNull().default("learner"),
  partnerId: text("partner_id"),
  organisationId: text("organisation_id"),
  // Learner personalisation (Coach-inspired)
  coachPersonality: coachPersonalityEnum("coach_personality").notNull().default("socratic_mentor"),
  learningStyle: text("learning_style"), // VARK: visual | auditory | kinesthetic | reading_writing
  accommodations: text("accommodations").array().notNull().default([]),
  // WhatsApp two-way channel
  phone: text("phone"),
  whatsappOptIn: boolean("whatsapp_opt_in").notNull().default(false),
  // Opt-in TOTP two-factor auth. mfaSecret holds the base32 secret from enrolment (present while
  // pending); mfaEnabled flips true only after the first code is confirmed. mfaBackupCodes stores
  // sha256 hashes of unused one-time recovery codes (never the codes themselves).
  mfaEnabled: boolean("mfa_enabled").notNull().default(false),
  mfaSecret: text("mfa_secret"),
  mfaBackupCodes: text("mfa_backup_codes").array().notNull().default([]),
  // POPIA consent: the privacy-policy version this user last accepted, and when.
  // Null = never consented (or consented before we tracked it) -> the consent
  // gate re-prompts. The append-only record lives in consent_events.
  consentVersion: text("consent_version"),
  consentedAt: timestamp("consented_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertUserSchema = createInsertSchema(usersTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof usersTable.$inferSelect;
