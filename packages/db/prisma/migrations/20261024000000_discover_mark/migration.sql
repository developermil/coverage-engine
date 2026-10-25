-- D32: market-wide discover high-water mark per source and IST day
CREATE TABLE "discover_mark" (
    "source" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "newest_at" TIMESTAMPTZ(3),
    "newest_id" TEXT,
    "completed_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "discover_mark_pkey" PRIMARY KEY ("source","day")
);
