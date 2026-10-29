import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import type { OcrEngine } from '../src/extract/ocr.ts';
import { runOcr } from '../src/stages/ocr.ts';
import { PrismaAnalyseStageRepo } from '../src/stages/prisma-analyse-repo.ts';
import { PrismaOcrRepo } from '../src/stages/prisma-ocr-repo.ts';
import { makePdf } from './make-pdf.ts';

// `pnpm test:db` only: real Postgres, database ce_test, migrated by scripts/test-db.ts.
let db: PrismaClient;
let blobDir: string;
let blobs: LocalBlobStore;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, document, extraction, job_run RESTART IDENTITY CASCADE');
  blobDir = mkdtempSync(join(tmpdir(), 'ce-blobs-'));
  blobs = new LocalBlobStore(blobDir);
});
afterAll(async () => {
  await db?.$disconnect();
  if (blobDir) rmSync(blobDir, { recursive: true, force: true });
});

const LINE = 'Net interest income grew 14 per cent year on year to Rs 2,431 crore. '.repeat(4);
const DAY = 86_400_000;

describe('OCR stage on Postgres (D112)', () => {
  it('stores the OCR text + per-page confidence, clears needs_ocr; analyse lists the recent OCR doc, not one filed > 7 days ago; a second run tries nothing', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE296A01032', name: 'Bajaj Finance Limited', nseSymbol: 'BAJFINANCE', bseCode: '500034' } });
    const ids: number[] = [];
    for (const [i, daysAgo] of [1, 20].entries()) {
      const bytes = makePdf(['', '', `scan ${i}`]);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { path } = await blobs.put(sha256, bytes);
      const text = Buffer.from(JSON.stringify(['', '', `scan ${i}`]));
      const textRef = (await blobs.put(createHash('sha256').update(text).digest('hex'), text)).path;
      const d = await db.document.create({ data: { stockId: stock.id, source: 'nse', sourceId: `o${i}`, docType: 'RESULTS', url: `https://example.test/o${i}`, filedAt: new Date(Date.now() - daysAgo * DAY), sha256, blobPath: path, status: 'extracted', pages: 3 } });
      await db.extraction.create({ data: { documentId: d.id, textRef, needsOcr: true, confidence: 0 } });
      ids.push(d.id);
    }
    const engine: OcrEngine = { page: async (_p, n) => ({ text: n <= 2 ? LINE : '', conf: 87.5 }) };
    const repo = new PrismaOcrRepo(db, blobs);
    const r = await runOcr({ repo, engine, log: () => {} });
    expect(r).toMatchObject({ nIn: 2, recovered: 2, deferred: 0 });
    const rows = await db.extraction.findMany({ orderBy: { documentId: 'asc' } });
    console.log(`D112 db: ${rows.map((x) => `#${x.documentId} needs_ocr=${x.needsOcr} ocr_used=${x.ocrUsed} conf=${x.confidence}`).join(' | ')}`);
    for (const x of rows) {
      expect(x).toMatchObject({ needsOcr: false, ocrUsed: true, confidence: 2 / 3 });
      expect(x.ocr).toMatchObject({ method: 'ocr', recovered: true, meanConf: 87.5, pages: [{ page: 1, source: 'ocr', conf: 87.5 }, { page: 2, source: 'ocr' }, { page: 3, source: 'ocr' }] });
      expect(JSON.parse(Buffer.from(await blobs.get(x.textRef)).toString('utf8'))[0]).toBe(LINE);
    }
    const listed = (await new PrismaAnalyseStageRepo(db, blobs).listToAnalyse(['RESULTS'])).map((d) => d.id);
    expect(listed).toEqual([ids[0]]); // the 20-day-old OCR doc waits (D104: it cannot reach a card)
    expect((await runOcr({ repo, engine, log: () => {} })).nIn).toBe(0);
  });
});
