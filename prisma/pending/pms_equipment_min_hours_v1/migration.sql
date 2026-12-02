-- pms_equipment_min_hours_v1: minimum monthly hours (30 days) captured at Vendor Rate Update for equipment indent items.
-- Idempotent, additive only. Rollback: down.sql
ALTER TABLE "pms_indent_item" ADD COLUMN IF NOT EXISTS "min_monthly_hours" DECIMAL(10,2);
-- Existing fleet asset (machine.id) linked to an equipment indent item, and PO / Work Order discriminator.
ALTER TABLE "pms_indent_item" ADD COLUMN IF NOT EXISTS "machine_id" TEXT;
ALTER TABLE "pms_po" ADD COLUMN IF NOT EXISTS "doc_type" TEXT NOT NULL DEFAULT 'PO';
