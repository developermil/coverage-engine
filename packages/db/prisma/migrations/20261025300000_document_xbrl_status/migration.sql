-- B-07b: the results XBRL of a RESULTS filing is fetched once (failed = retried next run and listed in the digest footer)
ALTER TABLE "document" ADD COLUMN "xbrl_status" TEXT;
ALTER TABLE "document" ADD COLUMN "xbrl_error" TEXT;
