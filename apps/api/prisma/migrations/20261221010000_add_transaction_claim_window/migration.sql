-- #1120: claim window and once-only notification flags. All null for existing rows.
-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "claimExpiresAt" TIMESTAMP(3),
ADD COLUMN     "claimRefundNoticeSentAt" TIMESTAMP(3),
ADD COLUMN     "claimReminderSentAt" TIMESTAMP(3),
ADD COLUMN     "claimedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Transaction_claimExpiresAt_idx" ON "Transaction"("claimExpiresAt");

