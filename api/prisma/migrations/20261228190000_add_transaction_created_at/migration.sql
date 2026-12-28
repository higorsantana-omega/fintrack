-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- The old rows never held when they were recorded. Their place in the table
-- (ctid) still tells the order, and this update is the last moment it does. The
-- instant is the latest date so far, at most now, and one more millisecond for
-- each row, so that it follows that order and stays before the new rows.
UPDATE "transactions" AS "row" SET "createdAt" = "old"."latest" + "old"."place" * INTERVAL '1 millisecond'
FROM (
  SELECT
    "id",
    MAX(LEAST("date", CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) OVER "recorded" AS "latest",
    ROW_NUMBER() OVER "recorded" AS "place"
  FROM "transactions"
  WINDOW "recorded" AS (PARTITION BY "userId" ORDER BY ctid)
) AS "old"
WHERE "row"."id" = "old"."id";
