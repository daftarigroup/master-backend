-- Additive only: optional transportation / thread charges on a PO. Existing rows get 0; no data is modified or removed.
ALTER TABLE "po_master" ADD COLUMN IF NOT EXISTS "transportation_charges" DECIMAL(12,2) DEFAULT 0;
ALTER TABLE "po_master" ADD COLUMN IF NOT EXISTS "thread_charges" DECIMAL(12,2) DEFAULT 0;
