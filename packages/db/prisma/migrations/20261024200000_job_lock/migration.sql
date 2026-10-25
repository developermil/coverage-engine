-- D36: single-instance lock for jobs that send exchange requests
CREATE TABLE "job_lock" (
    "name" TEXT NOT NULL,
    "job" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "host" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ NOT NULL,
    "heartbeat_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "job_lock_pkey" PRIMARY KEY ("name")
);
