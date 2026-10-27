-- Session 28 (doctor I4): the largest cap a call was checked against on that IST day, so a backfill day is held to its own cap
ALTER TABLE "llm_spend_daily" ADD COLUMN "cap_inr" DECIMAL(65,30);
