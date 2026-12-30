-- Equipment bills now cover a date range, so more than one bill per machine per month is allowed
DROP INDEX IF EXISTS "pms_equipment_bill_machine_period_key";

ALTER TABLE "pms_equipment_bill"
  ADD COLUMN IF NOT EXISTS "period_from" DATE,
  ADD COLUMN IF NOT EXISTS "period_to" DATE;

CREATE INDEX IF NOT EXISTS "pms_equipment_bill_machine_id_period_year_period_month_idx"
  ON "pms_equipment_bill"("machine_id", "period_year", "period_month");
