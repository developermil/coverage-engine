-- D92: BSE budget ledger (shadow run): one row per BSE request, counted per IST day and host
CREATE TABLE "bse_request" (
    "id" SERIAL NOT NULL,
    "at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ist_date" DATE NOT NULL,
    "host" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "job" TEXT,
    "slot" TEXT,
    "status" INTEGER,

    CONSTRAINT "bse_request_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "bse_request_ist_date_host_idx" ON "bse_request"("ist_date", "host");
