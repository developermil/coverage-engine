-- D101: a qual signal the latest analysis of its document no longer yields (new prompt version or the R1 table-row rule), kept but not scored or shown
ALTER TABLE "signal" ADD COLUMN "retired_at" TIMESTAMPTZ;
