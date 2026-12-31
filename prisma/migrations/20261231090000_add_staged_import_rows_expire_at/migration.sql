-- #184: the day the unresolved rows of a finished import are deleted.
-- Hand-written: apply with `migrate deploy`, never `migrate dev`.
ALTER TABLE "StagedImport" ADD COLUMN "rowsExpireAt" TIMESTAMP(3);
