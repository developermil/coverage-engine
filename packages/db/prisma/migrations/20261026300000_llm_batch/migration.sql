-- D81: Message Batches API submissions and their items
CREATE TABLE "llm_batch" (
    "id" TEXT NOT NULL,
    "submitted_at" TIMESTAMPTZ NOT NULL,
    "reserve_inr" DECIMAL(65,30) NOT NULL,
    "collected_at" TIMESTAMPTZ,

    CONSTRAINT "llm_batch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "llm_batch_item" (
    "id" SERIAL NOT NULL,
    "batch_id" TEXT NOT NULL,
    "custom_id" TEXT NOT NULL,
    "document_id" INTEGER NOT NULL,
    "doc_sha256" TEXT NOT NULL,
    "prompt_id" TEXT NOT NULL,
    "prompt_version" INTEGER NOT NULL,
    "model" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "layer" "AnalysisLayer" NOT NULL,
    "reserve_inr" DECIMAL(65,30) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "error" TEXT,

    CONSTRAINT "llm_batch_item_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "llm_batch_item_batch_id_custom_id_key" ON "llm_batch_item"("batch_id", "custom_id");

ALTER TABLE "llm_batch_item" ADD CONSTRAINT "llm_batch_item_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "llm_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
