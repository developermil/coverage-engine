import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { PrismaAnalyseStageRepo } from '../src/stages/prisma-analyse-repo.ts';

// `pnpm test:db` only (B-14b): real Postgres, database ce_test, migrated by scripts/test-db.ts.
let db: PrismaClient;
let blobDir: string;
let blobs: LocalBlobStore;

async function blob(json: unknown) {
  const bytes = Buffer.from(JSON.stringify(json));
  return (await blobs.put(createHash('sha256').update(bytes).digest('hex'), bytes)).path;
}

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, document, extraction, metric, job_run RESTART IDENTITY CASCADE');
  blobDir = mkdtempSync(join(tmpdir(), 'ce-blobs-'));
  blobs = new LocalBlobStore(blobDir);
});
afterAll(async () => {
  await db?.$disconnect();
  if (blobDir) rmSync(blobDir, { recursive: true, force: true });
});

describe('PrismaAnalyseStageRepo on Postgres (B-14b)', () => {
  it('lists text-layer docs, reads pages, picks the prior quarter, marks every row with the bytes', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE030A01027', name: 'Hindustan Unilever Limited', nseSymbol: 'HINDUNILVR', bseCode: '500696' } });
    const pages = await blob(['[page 1] Revenue grew', '[page 2] Margins']);
    const filedAt = new Date('2026-10-22T12:00:00Z'); // reports the quarter ended 2026-09-30
    const doc = (sourceId: string, docType: 'RESULTS' | 'ANNUAL_REPORT', sha: string, status: 'extracted' | 'fetched', needsOcr = false) =>
      db.document.create({
        data: { stockId: stock.id, source: 'bse', sourceId, docType, url: `https://example.test/${sourceId}`, filedAt, sha256: sha, status, extraction: status === 'extracted' ? { create: { textRef: pages, needsOcr } } : undefined },
      });
    const a = await doc('a', 'RESULTS', 'a'.repeat(64), 'extracted');
    const a2 = await doc('a2', 'RESULTS', 'a'.repeat(64), 'extracted'); // same bytes, other source id (D21)
    await doc('ocr', 'RESULTS', 'b'.repeat(64), 'extracted', true);
    await doc('ar', 'ANNUAL_REPORT', 'c'.repeat(64), 'extracted');
    await doc('fetched', 'RESULTS', 'd'.repeat(64), 'fetched');
    const metric = (periodEnd: string, metricName: string, value: number) =>
      db.metric.create({ data: { stockId: stock.id, periodEnd: new Date(periodEnd), metricName, value, unit: 'INR', method: 'xbrl' } });
    await metric('2026-03-31', 'revenue', 100);
    await metric('2026-06-30', 'revenue', 110);
    await metric('2026-06-30', 'pat', 20);
    await metric('2026-09-30', 'revenue', 999); // the quarter this filing reports: not "prev"

    const repo = new PrismaAnalyseStageRepo(db, blobs);
    const jobId = await repo.startJob('analyse');
    const listed = await repo.listToAnalyse(['RESULTS']);
    expect(listed.map((d) => d.id)).toEqual([a.id, a2.id]);
    expect(listed[0]!.stock).toEqual({ name: 'Hindustan Unilever Limited', nseSymbol: 'HINDUNILVR' });
    expect(await repo.textByPage(listed[0]!)).toEqual(['[page 1] Revenue grew', '[page 2] Margins']);
    expect(await repo.prevMetrics(listed[0]!)).toEqual({ period_end: '2026-06-30', revenue: 110, pat: 20 });

    await repo.markAnalysed('a'.repeat(64));
    await repo.markFailed('c'.repeat(64), 'boom');
    await repo.finishJob(jobId, { ok: true, nIn: 2, nOut: 2, error: null });
    const rows = await db.document.findMany({ orderBy: { id: 'asc' }, select: { sourceId: true, status: true, error: true } });
    expect(rows).toEqual([
      { sourceId: 'a', status: 'analysed', error: null },
      { sourceId: 'a2', status: 'analysed', error: null },
      { sourceId: 'ocr', status: 'extracted', error: null },
      { sourceId: 'ar', status: 'failed', error: 'boom' },
      { sourceId: 'fetched', status: 'fetched', error: null },
    ]);
    expect(await db.jobRun.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ stage: 'analyse', ok: true, nIn: 2, nOut: 2 });
  });
});
