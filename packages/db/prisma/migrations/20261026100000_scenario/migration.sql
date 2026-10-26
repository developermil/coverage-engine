-- B-15: scenario_writer cache, one row per (stock, sorted signal ids, prompt@version, model)
CREATE TABLE "scenario" (
    "id" SERIAL NOT NULL,
    "stock" TEXT NOT NULL,
    "signal_ids" TEXT NOT NULL,
    "prompt_id" TEXT NOT NULL,
    "prompt_version" INTEGER NOT NULL,
    "model" TEXT NOT NULL,
    "output" JSONB NOT NULL,
    "tokens_in" INTEGER NOT NULL,
    "tokens_out" INTEGER NOT NULL,
    "cost_inr" DECIMAL(65,30) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scenario_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "scenario_stock_signal_ids_prompt_id_prompt_version_model_key" ON "scenario"("stock", "signal_ids", "prompt_id", "prompt_version", "model");
