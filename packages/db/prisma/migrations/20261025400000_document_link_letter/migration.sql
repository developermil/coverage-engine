-- B-11b (D23): a BSE TRANSCRIPT link letter's outcome, and the transcript fetched from the URL it prints (its own document)
ALTER TABLE "document" ADD COLUMN "link_status" TEXT;
ALTER TABLE "document" ADD COLUMN "link_error" TEXT;
ALTER TABLE "document" ADD COLUMN "link_of_id" INTEGER;
CREATE INDEX "document_link_of_id_idx" ON "document"("link_of_id");
ALTER TABLE "document" ADD CONSTRAINT "document_link_of_id_fkey" FOREIGN KEY ("link_of_id") REFERENCES "document"("id") ON DELETE SET NULL ON UPDATE CASCADE;
