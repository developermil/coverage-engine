-- D120: analyst feedback on digest cards, imported from reply emails (vote 'Y' | 'N', checked in code)
CREATE TABLE "card_feedback" (
    "id" SERIAL NOT NULL,
    "tenant" TEXT NOT NULL,
    "digest_date" DATE NOT NULL,
    "symbol" TEXT NOT NULL,
    "vote" TEXT NOT NULL,
    "raw_text" TEXT NOT NULL,
    "import_batch" TEXT NOT NULL,
    "imported_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "card_feedback_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "card_feedback_tenant_digest_date_symbol_import_batch_key" ON "card_feedback"("tenant", "digest_date", "symbol", "import_batch");
