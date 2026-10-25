-- B-19: cross-source dedupe, a linked document points at the copy of the filing that is analysed
ALTER TABLE "document" ADD COLUMN "dup_of_id" INTEGER;

-- CreateIndex
CREATE INDEX "document_dup_of_id_idx" ON "document"("dup_of_id");

-- AddForeignKey
ALTER TABLE "document" ADD CONSTRAINT "document_dup_of_id_fkey" FOREIGN KEY ("dup_of_id") REFERENCES "document"("id") ON DELETE SET NULL ON UPDATE CASCADE;
