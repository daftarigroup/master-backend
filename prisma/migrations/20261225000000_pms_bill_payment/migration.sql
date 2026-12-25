CREATE TABLE "pms_bill_payment" (
    "id" SERIAL NOT NULL,
    "bill_type" TEXT NOT NULL,
    "bill_ref" TEXT NOT NULL,
    "percent" DECIMAL(7,2) NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "paid_on" DATE NOT NULL,
    "mode" TEXT,
    "reference" TEXT,
    "remarks" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMPTZ,
    "cancelled_by" TEXT,
    CONSTRAINT "pms_bill_payment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "pms_bill_payment_bill_type_bill_ref_idx" ON "pms_bill_payment"("bill_type", "bill_ref");

-- Sub contractor vouchers already marked paid before part payments existed count as paid in full.
INSERT INTO "pms_bill_payment" ("bill_type", "bill_ref", "percent", "amount", "paid_on", "mode", "remarks")
SELECT 'SUBCON', "id"::text, 100, "total_amount", COALESCE("bill_date", "updated_at"::date), 'Earlier voucher', 'Paid before part payments were introduced'
FROM "pms_rm_bill"
WHERE "bill_type" = 'Actual' AND "status" = 'billed' AND "total_amount" > 0;
