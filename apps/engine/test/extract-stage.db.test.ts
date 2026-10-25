import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { PdfExtractor } from '../src/extract/pdf.ts';
import { runExtract } from '../src/stages/extract.ts';
import { PrismaExtractRepo } from '../src/stages/prisma-extract-repo.ts';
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

const LONG = 'RevenuefromoperationsProfitbeforetaxEarningspershare'.repeat(5);

describe('extract stage on Postgres (B-16b done_when)', () => {
  it('fetched → extracted, needs_ocr per D22, failures marked failed with error; second run changes 0 rows', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE030A01027', name: 'Hindustan Unilever Limited', nseSymbol: 'HINDUNILVR', bseCode: '500696' } });
    const files = [makePdf([LONG, LONG]), makePdf([LONG, LONG]), makePdf([LONG, '', 'sig']), new TextEncoder().encode('<html>not a pdf</html>')];
    for (const [i, bytes] of files.entries()) {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { path } = await blobs.put(sha256, bytes);
      await db.document.create({ data: { stockId: stock.id, source: 'bse', sourceId: `d${i}`, docType: 'RESULTS', url: `https://example.test/d${i}`, filedAt: new Date('2026-10-22T12:00:00Z'), sha256, blobPath: path, status: 'fetched' } });
    }
    await db.document.create({ data: { stockId: stock.id, source: 'bse', sourceId: 'd9', docType: 'RESULTS', url: 'https://example.test/d9', filedAt: new Date('2026-10-22T12:00:00Z') } });

    const repo = new PrismaExtractRepo(db);
    const counts = async () => ({
      extracted: await db.document.count({ where: { status: 'extracted' } }),
      failedWithError: await db.document.count({ where: { status: 'failed', error: { not: null } } }),
      needsOcr: await db.extraction.count({ where: { needsOcr: true } }),
      extractionRows: await db.extraction.count(),
      discovered: await db.document.count({ where: { status: 'discovered' } }),
    });
    const r1 = await runExtract({ repo, extractor: new PdfExtractor(blobs), blobs, log: () => {} });
    const c1 = await counts();
    const r2 = await runExtract({ repo, extractor: new PdfExtractor(blobs), blobs, log: () => {} });
    const c2 = await counts();
    console.log(`B-16b run1: to_extract=${r1.nIn} extracted=${r1.nOut} failed=${r1.failed} needs_ocr=${r1.needsOcr} | SQL ${JSON.stringify(c1)}`);
    console.log(`B-16b run2: to_extract=${r2.nIn} extracted=${r2.nOut} failed=${r2.failed} needs_ocr=${r2.needsOcr} | SQL ${JSON.stringify(c2)}`);

    expect([r1.nIn, r1.nOut, r1.failed, r1.needsOcr]).toEqual([4, 3, 1, 1]);
    expect(c1).toEqual({ extracted: 3, failedWithError: 1, needsOcr: 1, extractionRows: 3, discovered: 1 });
    expect([r2.nIn, r2.nOut, r2.failed, r2.needsOcr]).toEqual([0, 0, 0, 0]);
    expect(c2).toEqual(c1);
    expect((await db.document.findMany({ where: { status: 'extracted' }, orderBy: { id: 'asc' } })).map((d) => d.pages)).toEqual([2, 2, 3]);
    expect(await db.jobRun.count({ where: { stage: 'extract' } })).toBe(2);
  });
});
