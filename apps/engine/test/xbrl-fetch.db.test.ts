import { readFileSync } from 'node:fs';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDigestData } from '../src/digest/prisma-repo.ts';
import { PrismaMetricRepo } from '../src/metrics/prisma-repo.ts';
import { PrismaXbrlFetchRepo } from '../src/stages/prisma-xbrl-fetch-repo.ts';
import { runXbrlFetch, type XbrlBseSource, type XbrlNseSource } from '../src/stages/xbrl-fetch.ts';

// `pnpm test:db` only: real Postgres, database ce_test, migrated by scripts/test-db.ts.
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, document, metric, job_run RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

const HDFC = readFileSync(new URL('./fixtures/xbrl/bfsi/hdfcbank-2024-12-31-consolidated.xml', import.meta.url), 'utf8');

describe('xbrl fetch stage on Postgres (B-07b done_when)', () => {
  it('new RESULTS filings → metric rows (method xbrl, source_doc_id); re-run fetches 0, inserts 0; a failure is retryable and in the footer', async () => {
    const hdfc = await db.stock.create({ data: { isin: 'INE040A01034', name: 'HDFC Bank Limited', nseSymbol: 'HDFCBANK', bseCode: '500180', sector: 'Banks' } });
    const other = await db.stock.create({ data: { isin: 'INE000X01011', name: 'Other Limited', nseSymbol: 'OTHER', bseCode: '599999' } });
    const filedAt = new Date('2025-01-18T15:00:00+05:30');
    const mk = (stockId: number, sourceId: string, docType: 'RESULTS' | 'TRANSCRIPT', dupOfId?: number) =>
      db.document.create({ data: { stockId, source: 'nse', sourceId, docType, url: `https://example.test/${sourceId}`, filedAt, dupOfId } });
    const d1 = await mk(hdfc.id, 'r1', 'RESULTS');
    await mk(hdfc.id, 'r1-bse', 'RESULTS', d1.id); // the BSE copy of the same filing (B-19): not fetched again
    await mk(hdfc.id, 't1', 'TRANSCRIPT');
    const d2 = await mk(other.id, 'r2', 'RESULTS');

    const requests: string[] = [];
    let nseFails = true;
    const nse: XbrlNseSource = {
      async financialResults() {
        requests.push('nse-list');
        return [
          { symbol: 'HDFCBANK', consolidated: true, periodEnd: '2024-12-31', filedAt: null, xbrlUrl: 'https://nsearchives.nseindia.com/h.xml' },
          { symbol: 'OTHER', consolidated: true, periodEnd: '2024-12-31', filedAt: null, xbrlUrl: 'https://nsearchives.nseindia.com/o.xml' },
        ];
      },
      async downloadXbrl(url) {
        requests.push(url);
        if (url.endsWith('o.xml') && nseFails) throw new Error('HTTP 503 for o.xml');
        return HDFC;
      },
    };
    const bse: XbrlBseSource = {
      async listResultsXbrl() {
        throw new Error('BSE not expected');
      },
      async downloadXbrl() {
        throw new Error('BSE not expected');
      },
    };
    const repo = new PrismaXbrlFetchRepo(db);
    const metrics = new PrismaMetricRepo(db);
    const run = () => runXbrlFetch({ repo, metrics, nse, bse, log: () => {} });

    const r1 = await run();
    const rows1 = await db.metric.count({ where: { sourceDocId: d1.id, method: { in: ['xbrl', 'computed'] } } });
    const xbrlRows = await db.metric.count({ where: { sourceDocId: d1.id, method: 'xbrl' } });
    const { footer } = await loadDigestData(db, { forDate: '2025-01-19', now: new Date('2025-01-19T07:30:00+05:30'), capInr: 100, skippedPrompts: [], staleDays: 120 });
    console.log(`B-07b db: run1 pending=${r1.nIn} ingested=${r1.nOut} failed=${r1.failed} rows=${r1.rows} (xbrl ${xbrlRows}) requests=${requests.length} footer_failed=${footer.failed.map((f) => f.label).join('|')}`);
    expect(r1).toMatchObject({ nIn: 2, nOut: 1, failed: 1 });
    expect(r1.rows).toBe(rows1);
    expect(xbrlRows).toBeGreaterThan(0);
    expect(footer.failed).toEqual([{ label: 'OTHER RESULTS filed 2025-01-18 (XBRL)', url: 'https://example.test/r2', error: 'XBRL: HTTP 503 for o.xml' }]);

    nseFails = false;
    const n = requests.length;
    const r2 = await run();
    expect(r2).toMatchObject({ nIn: 1, nOut: 1, failed: 0 }); // only the failed one is retried
    expect(requests.slice(n)).toEqual(['nse-list', 'https://nsearchives.nseindia.com/o.xml']);

    const total = await db.metric.count();
    const n3 = requests.length;
    const r3 = await run();
    console.log(`B-07b db: run3 pending=${r3.nIn} ingested=${r3.nOut} rows=${r3.rows} new_requests=${requests.length - n3} metric_rows ${total} -> ${await db.metric.count()}`);
    expect(r3).toMatchObject({ nIn: 0, nOut: 0, rows: 0 });
    expect(requests.length).toBe(n3);
    expect(await db.metric.count()).toBe(total);
    expect((await db.document.findUnique({ where: { id: d2.id } }))?.xbrlStatus).toBe('ingested');
    const jobs = await db.jobRun.findMany({ where: { stage: 'xbrl' }, orderBy: { id: 'asc' } });
    expect(jobs.map((j) => j.ok)).toEqual([false, true, true]);
  });
});
