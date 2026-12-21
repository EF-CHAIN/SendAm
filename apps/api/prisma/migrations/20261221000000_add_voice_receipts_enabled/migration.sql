-- #1124: spoken receipts are opt-in, so existing users start with them off.
ALTER TABLE "User" ADD COLUMN "voiceReceiptsEnabled" BOOLEAN NOT NULL DEFAULT false;
