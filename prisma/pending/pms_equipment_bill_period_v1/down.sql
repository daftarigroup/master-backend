-- Fails on the unique index if two bills of one machine now start in the same month.
DROP INDEX IF EXISTS "pms_equipment_bill_machine_id_period_year_period_month_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "pms_equipment_bill_machine_period_key" ON "pms_equipment_bill"("machine_id", "period_year", "period_month");
ALTER TABLE "pms_equipment_bill" DROP COLUMN IF EXISTS "period_from";
ALTER TABLE "pms_equipment_bill" DROP COLUMN IF EXISTS "period_to";
