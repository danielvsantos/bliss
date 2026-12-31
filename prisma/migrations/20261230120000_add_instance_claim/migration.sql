-- Claim mode (SIGNUP_MODE=claim): records that this instance was claimed.
-- Hand-written: apply with `prisma migrate deploy`, never `migrate dev` (see
-- CLAUDE.md, pgvector rule).
--
-- Global table (no tenantId) holding at most one row: the primary key plus the
-- CHECK allow only id = 1. Inserting that row is what claims the instance.
--
-- "claimedByTenantId" has NO foreign key on purpose: the record must survive
-- the deletion of the claiming workspace. NULL means only "the instance was
-- already in use when claim mode was turned on".

-- CreateTable
CREATE TABLE IF NOT EXISTS "InstanceClaim" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedByTenantId" TEXT,

    CONSTRAINT "InstanceClaim_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "InstanceClaim_single_row_check" CHECK ("id" = 1)
);
