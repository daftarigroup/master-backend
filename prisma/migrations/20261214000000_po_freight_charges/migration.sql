-- Additive only: proper "freight_charges" column on store POs and PMS POs.
-- Replaces the mis-named "thread_charges" column from 20261210000000 (typo for freight).
-- thread_charges is NOT dropped or modified; it is only copied once into freight_charges
-- and is no longer read or written by the app. It can be dropped later after you verify.
ALTER TABLE "po_master" ADD COLUMN IF NOT EXISTS "freight_charges" DECIMAL(12,2) DEFAULT 0;
ALTER TABLE "pms_po" ADD COLUMN IF NOT EXISTS "freight_charges" DECIMAL(12,2) DEFAULT 0;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'po_master' AND column_name = 'thread_charges'
  ) THEN
    UPDATE "po_master"
       SET "freight_charges" = "thread_charges"
     WHERE COALESCE("thread_charges", 0) <> 0
       AND COALESCE("freight_charges", 0) = 0;
  END IF;
END $$;
