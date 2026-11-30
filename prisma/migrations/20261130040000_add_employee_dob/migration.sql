ALTER TABLE "employee" ADD COLUMN IF NOT EXISTS "dob" TEXT;

-- Employees who joined through the candidate pipeline already gave their date of birth
UPDATE "employee" e
SET "dob" = to_char(c."dob" AT TIME ZONE 'UTC', 'YYYY-MM-DD')
FROM "hr_candidate" c
WHERE e."candidate_id" = c."id" AND e."dob" IS NULL AND c."dob" IS NOT NULL;
