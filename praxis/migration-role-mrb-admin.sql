-- MRB hub administrator role and the "pending" sign-up status. Additive + idempotent.
-- The hub also applies these at boot (lib/hubAutoSetup). ALTER TYPE ... ADD VALUE cannot run in a transaction.
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'mrb_admin';
ALTER TYPE user_status ADD VALUE IF NOT EXISTS 'pending';
