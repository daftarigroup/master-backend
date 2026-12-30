-- pms_equipment_bill_period_v1: equipment bills cover a From–To date range instead of one calendar month.
-- Idempotent. Old rows keep NULL dates and are read as their whole month. Apply BEFORE deploying the new backend. Rollback: down.sql
ALTER TABLE "pms_equipment_bill" ADD COLUMN IF NOT EXISTS "period_from" DATE;
ALTER TABLE "pms_equipment_bill" ADD COLUMN IF NOT EXISTS "period_to" DATE;
-- two part-month bills in one month are now valid; overlap is checked by the service
DROP INDEX IF EXISTS "pms_equipment_bill_machine_period_key";
CREATE INDEX IF NOT EXISTS "pms_equipment_bill_machine_id_period_year_period_month_idx" ON "pms_equipment_bill"("machine_id", "period_year", "period_month");
