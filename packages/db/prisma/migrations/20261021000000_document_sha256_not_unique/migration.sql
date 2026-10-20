-- DropIndex
DROP INDEX "document_sha256_key";

-- CreateIndex
CREATE INDEX "document_sha256_idx" ON "document"("sha256");

