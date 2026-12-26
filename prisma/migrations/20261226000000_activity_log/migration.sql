CREATE TABLE "activity_log" (
    "id" BIGSERIAL NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" TEXT,
    "role" TEXT,
    "module" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "record_ref" TEXT,
    "page" TEXT,
    "details" JSONB,
    CONSTRAINT "activity_log_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "activity_log_created_at_idx" ON "activity_log"("created_at");
CREATE INDEX "activity_log_user_id_id_idx" ON "activity_log"("user_id", "id");
CREATE INDEX "activity_log_module_id_idx" ON "activity_log"("module", "id");
