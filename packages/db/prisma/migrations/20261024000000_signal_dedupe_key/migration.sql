-- AlterTable
ALTER TABLE "signal" ADD COLUMN     "dedupe_key" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "signal_dedupe_key_key" ON "signal"("dedupe_key");
