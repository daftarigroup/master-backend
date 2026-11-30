CREATE TABLE "support_query" (
    "id" BIGSERIAL NOT NULL,
    "raised_by_id" BIGINT NOT NULL,
    "reported_by_id" BIGINT NOT NULL,
    "reported_by_name" TEXT NOT NULL,
    "assigned_to_id" BIGINT,
    "assigned_to_name" TEXT,
    "system_name" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "problem" TEXT NOT NULL,
    "expected_solution" TEXT NOT NULL,
    "expected_date" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "resolved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "support_query_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "support_query_reported_by_id_idx" ON "support_query"("reported_by_id");
CREATE INDEX "support_query_assigned_to_id_idx" ON "support_query"("assigned_to_id");
