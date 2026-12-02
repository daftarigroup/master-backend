-- pms_equipment_billing_v1: monthly bills for hired equipment (min monthly hours vs actual runtime hours from machine logs).
-- Idempotent, additive. Rollback: down.sql
CREATE TABLE IF NOT EXISTS "pms_equipment_bill" (
    "id" SERIAL NOT NULL,
    "bill_no" TEXT NOT NULL,
    "machine_id" TEXT NOT NULL,
    "machine_name" TEXT NOT NULL,
    "registration_no" TEXT,
    "po_number" TEXT,
    "project_id" BIGINT,
    "project_name" TEXT,
    "vendor_name" TEXT,
    "period_year" INTEGER NOT NULL,
    "period_month" INTEGER NOT NULL,
    "actual_hours" DECIMAL(10,2) NOT NULL,
    "min_hours" DECIMAL(10,2) NOT NULL,
    "billable_hours" DECIMAL(10,2) NOT NULL,
    "extra_hours" DECIMAL(10,2) NOT NULL,
    "rate_per_hour" DECIMAL(15,2) NOT NULL,
    "base_amount" DECIMAL(15,2) NOT NULL,
    "gst_percent" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "gst_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "total_amount" DECIMAL(15,2) NOT NULL,
    "log_count" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'Generated',
    "remarks" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pms_equipment_bill_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "pms_equipment_bill_bill_no_key" ON "pms_equipment_bill"("bill_no");
CREATE UNIQUE INDEX IF NOT EXISTS "pms_equipment_bill_machine_period_key" ON "pms_equipment_bill"("machine_id", "period_year", "period_month");
CREATE INDEX IF NOT EXISTS "pms_equipment_bill_project_id_idx" ON "pms_equipment_bill"("project_id");
