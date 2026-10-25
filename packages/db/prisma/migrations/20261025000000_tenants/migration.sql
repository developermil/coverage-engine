-- CreateTable
CREATE TABLE "tenant" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "delivery" JSONB NOT NULL,
    "formats" TEXT[],
    "model_policy" TEXT,

    CONSTRAINT "tenant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_watchlist" (
    "tenant_id" TEXT NOT NULL,
    "stock_id" INTEGER NOT NULL,

    CONSTRAINT "tenant_watchlist_pkey" PRIMARY KEY ("tenant_id","stock_id")
);

-- CreateTable
CREATE TABLE "tenant_prompt" (
    "tenant_id" TEXT NOT NULL,
    "prompt_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "layer" "AnalysisLayer" NOT NULL DEFAULT 'client',
    "yaml" TEXT NOT NULL,

    CONSTRAINT "tenant_prompt_pkey" PRIMARY KEY ("tenant_id","prompt_id","version")
);

-- AddForeignKey
ALTER TABLE "tenant_watchlist" ADD CONSTRAINT "tenant_watchlist_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tenant_watchlist" ADD CONSTRAINT "tenant_watchlist_stock_id_fkey" FOREIGN KEY ("stock_id") REFERENCES "stock"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tenant_prompt" ADD CONSTRAINT "tenant_prompt_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

