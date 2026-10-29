-- D112: how an OCR text was made (method, per-page confidence, recovered, reason), null = never OCR-tried
ALTER TABLE "extraction" ADD COLUMN "ocr" JSONB;
