-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "DocType" AS ENUM ('RESULTS', 'ANNUAL_REPORT', 'TRANSCRIPT', 'CONCALL_AUDIO', 'INVESTOR_PPT', 'OTHER');

-- CreateEnum
CREATE TYPE "DocStatus" AS ENUM ('discovered', 'fetched', 'extracted', 'analysed', 'failed');

-- CreateEnum
CREATE TYPE "MetricMethod" AS ENUM ('xbrl', 'llm', 'computed');

-- CreateEnum
CREATE TYPE "AnalysisLayer" AS ENUM ('core', 'client');

-- CreateEnum
CREATE TYPE "SignalKind" AS ENUM ('quant', 'qual');

-- CreateTable
CREATE TABLE "stock" (
    "id" SERIAL NOT NULL,
    "nse_symbol" TEXT,
    "bse_code" TEXT,
    "isin" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sector" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "stock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document" (
    "id" SERIAL NOT NULL,
    "stock_id" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "doc_type" "DocType" NOT NULL,
    "url" TEXT NOT NULL,
    "filed_at" TIMESTAMPTZ NOT NULL,
    "discovered_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sha256" TEXT,
    "blob_path" TEXT,
    "pages" INTEGER,
    "status" "DocStatus" NOT NULL DEFAULT 'discovered',
    "error" TEXT,

    CONSTRAINT "document_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extraction" (
    "document_id" INTEGER NOT NULL,
    "text_ref" TEXT NOT NULL,
    "sections" JSONB,
    "xbrl_facts" JSONB,
    "needs_ocr" BOOLEAN NOT NULL DEFAULT false,
    "ocr_used" BOOLEAN NOT NULL DEFAULT false,
    "confidence" DOUBLE PRECISION,

    CONSTRAINT "extraction_pkey" PRIMARY KEY ("document_id")
);

-- CreateTable
CREATE TABLE "metric" (
    "id" SERIAL NOT NULL,
    "stock_id" INTEGER NOT NULL,
    "period_end" DATE NOT NULL,
    "metric_name" TEXT NOT NULL,
    "value" DECIMAL(65,30) NOT NULL,
    "unit" TEXT NOT NULL,
    "source_doc_id" INTEGER,
    "method" "MetricMethod" NOT NULL,

    CONSTRAINT "metric_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_daily" (
    "stock_id" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "close" DECIMAL(65,30) NOT NULL,
    "volume" BIGINT NOT NULL,

    CONSTRAINT "price_daily_pkey" PRIMARY KEY ("stock_id","date")
);

-- CreateTable
CREATE TABLE "analysis" (
    "id" SERIAL NOT NULL,
    "document_id" INTEGER NOT NULL,
    "doc_sha256" TEXT NOT NULL,
    "prompt_id" TEXT NOT NULL,
    "prompt_version" INTEGER NOT NULL,
    "model" TEXT NOT NULL,
    "layer" "AnalysisLayer" NOT NULL DEFAULT 'core',
    "scope" TEXT NOT NULL DEFAULT 'core',
    "output" JSONB NOT NULL,
    "tokens_in" INTEGER NOT NULL,
    "tokens_out" INTEGER NOT NULL,
    "cost_inr" DECIMAL(65,30) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analysis_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signal" (
    "id" SERIAL NOT NULL,
    "stock_id" INTEGER NOT NULL,
    "rule_id" TEXT NOT NULL,
    "kind" "SignalKind" NOT NULL,
    "severity" SMALLINT NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "payload" JSONB NOT NULL,
    "evidence" JSONB,
    "detected_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "digest_id" INTEGER,

    CONSTRAINT "signal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "digest" (
    "id" SERIAL NOT NULL,
    "for_date" DATE NOT NULL,
    "html_ref" TEXT,
    "sent_email_at" TIMESTAMPTZ,
    "sent_slack_at" TIMESTAMPTZ,
    "n_cards" INTEGER NOT NULL DEFAULT 0,
    "footer" JSONB,

    CONSTRAINT "digest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job_run" (
    "id" SERIAL NOT NULL,
    "stage" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ,
    "ok" BOOLEAN,
    "n_in" INTEGER NOT NULL DEFAULT 0,
    "n_out" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "job_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_spend_daily" (
    "date" DATE NOT NULL,
    "cost_inr" DECIMAL(65,30) NOT NULL DEFAULT 0,

    CONSTRAINT "llm_spend_daily_pkey" PRIMARY KEY ("date")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_nse_symbol_key" ON "stock"("nse_symbol");

-- CreateIndex
CREATE UNIQUE INDEX "stock_bse_code_key" ON "stock"("bse_code");

-- CreateIndex
CREATE UNIQUE INDEX "stock_isin_key" ON "stock"("isin");

-- CreateIndex
CREATE UNIQUE INDEX "document_sha256_key" ON "document"("sha256");

-- CreateIndex
CREATE INDEX "document_status_idx" ON "document"("status");

-- CreateIndex
CREATE UNIQUE INDEX "document_source_source_id_key" ON "document"("source", "source_id");

-- CreateIndex
CREATE UNIQUE INDEX "metric_stock_id_period_end_metric_name_key" ON "metric"("stock_id", "period_end", "metric_name");

-- CreateIndex
CREATE UNIQUE INDEX "analysis_doc_sha256_prompt_id_prompt_version_model_scope_key" ON "analysis"("doc_sha256", "prompt_id", "prompt_version", "model", "scope");

-- CreateIndex
CREATE UNIQUE INDEX "digest_for_date_key" ON "digest"("for_date");

-- AddForeignKey
ALTER TABLE "document" ADD CONSTRAINT "document_stock_id_fkey" FOREIGN KEY ("stock_id") REFERENCES "stock"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extraction" ADD CONSTRAINT "extraction_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "metric" ADD CONSTRAINT "metric_stock_id_fkey" FOREIGN KEY ("stock_id") REFERENCES "stock"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "metric" ADD CONSTRAINT "metric_source_doc_id_fkey" FOREIGN KEY ("source_doc_id") REFERENCES "document"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_daily" ADD CONSTRAINT "price_daily_stock_id_fkey" FOREIGN KEY ("stock_id") REFERENCES "stock"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analysis" ADD CONSTRAINT "analysis_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "signal" ADD CONSTRAINT "signal_stock_id_fkey" FOREIGN KEY ("stock_id") REFERENCES "stock"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "signal" ADD CONSTRAINT "signal_digest_id_fkey" FOREIGN KEY ("digest_id") REFERENCES "digest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

