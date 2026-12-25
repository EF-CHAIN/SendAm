ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "traceparent" TEXT;
ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "tracestate" TEXT;
ALTER TABLE "DepositOutboxRecord" ADD COLUMN IF NOT EXISTS "traceparent" TEXT;
ALTER TABLE "DepositOutboxRecord" ADD COLUMN IF NOT EXISTS "tracestate" TEXT;
