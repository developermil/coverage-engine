-- D115: NSE bhavcopy is the primary price file, BSE the fallback (existing rows came from BSE)
ALTER TABLE "price_daily" ADD COLUMN "prev_close" DECIMAL(65,30);
ALTER TABLE "price_daily" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'bse';
