-- D91: a qual signal merged into another before scoring (the same fact from another filing), kept in the table, not deleted
ALTER TABLE "signal" ADD COLUMN "dup_of_id" INTEGER;
ALTER TABLE "signal" ADD CONSTRAINT "signal_dup_of_id_fkey" FOREIGN KEY ("dup_of_id") REFERENCES "signal"("id") ON DELETE SET NULL ON UPDATE CASCADE;
