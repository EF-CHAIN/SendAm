-- Tables and columns that schema.prisma declares but no migration created.
-- Additive only, and safe to run where they already exist.

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "deletionStatus" TEXT,
ADD COLUMN IF NOT EXISTS "legalHold" BOOLEAN DEFAULT false;

ALTER TABLE "Wallet" ADD COLUMN IF NOT EXISTS "keyVersion" TEXT DEFAULT 'v1';

CREATE TABLE IF NOT EXISTS "LedgerEntry" (
    "id" TEXT NOT NULL,
    "debitAccountId" TEXT NOT NULL,
    "creditAccountId" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "description" TEXT,
    "transactionId" TEXT,
    "reference" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SanctionsScreeningResult" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "subjectType" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "listVersion" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "matches" JSONB NOT NULL DEFAULT '[]',
    "screenedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decisionOwner" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SanctionsScreeningResult_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "KycApproval" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "proposedChanges" JSONB NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "approvedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KycApproval_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "VoiceProfile" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "embedding" BYTEA NOT NULL,
    "enrollmentCount" INTEGER NOT NULL DEFAULT 1,
    "lastVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VoiceProfile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "UserErasure" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "actorType" TEXT NOT NULL DEFAULT 'system',
    "actorId" TEXT,
    "reason" TEXT NOT NULL,
    "jurisdiction" TEXT,
    "legalHold" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'completed',
    "executedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserErasure_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "LedgerEntry_debitAccountId_idx" ON "LedgerEntry"("debitAccountId");

CREATE INDEX IF NOT EXISTS "LedgerEntry_creditAccountId_idx" ON "LedgerEntry"("creditAccountId");

CREATE INDEX IF NOT EXISTS "LedgerEntry_currency_createdAt_idx" ON "LedgerEntry"("currency", "createdAt");

CREATE INDEX IF NOT EXISTS "LedgerEntry_transactionId_idx" ON "LedgerEntry"("transactionId");

CREATE INDEX IF NOT EXISTS "LedgerEntry_createdAt_idx" ON "LedgerEntry"("createdAt");

CREATE INDEX IF NOT EXISTS "SanctionsScreeningResult_profileId_screenedAt_idx" ON "SanctionsScreeningResult"("profileId", "screenedAt");

CREATE INDEX IF NOT EXISTS "SanctionsScreeningResult_subjectId_screenedAt_idx" ON "SanctionsScreeningResult"("subjectId", "screenedAt");

CREATE INDEX IF NOT EXISTS "SanctionsScreeningResult_status_screenedAt_idx" ON "SanctionsScreeningResult"("status", "screenedAt");

CREATE INDEX IF NOT EXISTS "SanctionsScreeningResult_provider_listVersion_idx" ON "SanctionsScreeningResult"("provider", "listVersion");

CREATE INDEX IF NOT EXISTS "KycApproval_profileId_idx" ON "KycApproval"("profileId");

CREATE INDEX IF NOT EXISTS "KycApproval_status_idx" ON "KycApproval"("status");

CREATE INDEX IF NOT EXISTS "KycApproval_requestedBy_idx" ON "KycApproval"("requestedBy");

CREATE UNIQUE INDEX IF NOT EXISTS "VoiceProfile_userId_key" ON "VoiceProfile"("userId");

CREATE INDEX IF NOT EXISTS "VoiceProfile_userId_idx" ON "VoiceProfile"("userId");

CREATE INDEX IF NOT EXISTS "UserErasure_userId_executedAt_idx" ON "UserErasure"("userId", "executedAt");

CREATE INDEX IF NOT EXISTS "UserErasure_status_idx" ON "UserErasure"("status");

DO $$ BEGIN
  ALTER TABLE "SanctionsScreeningResult" ADD CONSTRAINT "SanctionsScreeningResult_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "KycProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "VoiceProfile" ADD CONSTRAINT "VoiceProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "UserErasure" ADD CONSTRAINT "UserErasure_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
