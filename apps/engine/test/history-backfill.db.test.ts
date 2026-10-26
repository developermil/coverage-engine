import { readFileSync } from 'node:fs';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaMetricRepo } from '../src/metrics/prisma-repo.ts';
import { type HistoryStock, lastQuarterEnds, runHistoryBackfill, type ListCache, type SkipLedger } from '../src/stages/history-backfill.ts';
import { PrismaHistoryRepo } from '../src/stages/prisma-history-repo.ts';
import type { XbrlBseSource } from '../src/stages/xbrl-fetch.ts';

// `pnpm test:db` only: real Postgres, database ce_test.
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

const NOW = new Date('2026-10-26T15:00:00+05:30');
const CIPLA = readFileSync(new URL('./fixtures/xbrl/cipla-q2fy25-consolidated.xml', import.meta.url), 'utf8');
const QSTART: Record<string, string> = { '03-31': '01-01', '06-30': '04-01', '09-30': '07-01', '12-31': '10-01' };
const xbrlFor = (end: string) => CIPLA.replaceAll('2024-09-30', end).replaceAll('2024-07-01', `${end.slice(0, 4)}-${QSTART[end.slice(5)]}`);

describe('backfill-history on Postgres (B-20)', () => {
  it('3 stocks × 8 quarters: 3 lists + 24 files, metric rows written per stock; a re-run sends 0 and writes 0', async () => {
    const stocks: HistoryStock[] = [];
    for (const [i, sym] of ['AAA', 'BBB', 'CCC'].entries()) {
      const s = await db.stock.create({ data: { isin: `INE00000${i}A01010`, name: sym, nseSymbol: sym, bseCode: String(500200 + i) } });
      stocks.push({ stockId: s.id, name: sym, bseCode: s.bseCode, sector: null });
    }
    const ends = lastQuarterEnds(NOW, 10);
    const sent: string[] = [];
    const bse: XbrlBseSource = {
      async listResultsXbrl(code) {
        sent.push('api');
        return ends.map((e) => ({ quarterCode: e, periodEnd: e, filedAt: new Date(), url: `https://www.bseindia.com/x/${code}_${e}.xml`, ixbrlUrl: null, standalone: null }));
      },
      async downloadXbrl(q) {
        sent.push('www');
        return xbrlFor(/_(\d{4}-\d{2}-\d{2})\.xml$/.exec(q.url)![1]!);
      },
    };
    const lists = new Map<string, Awaited<ReturnType<XbrlBseSource['listResultsXbrl']>>>();
    const cache: ListCache = { get: (c) => lists.get(c) ?? null, put: (c, q) => void lists.set(c, q) };
    const skips: SkipLedger = { get: () => undefined, set: () => {} };
    const go = () => runHistoryBackfill({ repo: new PrismaHistoryRepo(db), metrics: new PrismaMetricRepo(db), bse, stocks, quarters: 8, now: NOW, lists: cache, skips, maxApi: 10, maxWww: 100, log: () => {} });
    const r1 = await go();
    const rows1 = await db.metric.count();
    const quarters = await db.metric.findMany({ where: { method: 'xbrl' }, distinct: ['stockId', 'periodEnd'], select: { stockId: true } });
    const sent1 = sent.length;
    const r2 = await go();
    const rows2 = await db.metric.count();
    const job = await db.jobRun.findFirst({ where: { stage: 'backfill-history' }, orderBy: { id: 'asc' } });
    console.log(`B-20 db: run1 api=${r1.requests['api.bseindia.com']} www=${r1.requests['www.bseindia.com']} ingested=${r1.nOut} rows=${rows1} (stock,quarter) pairs=${quarters.length} covered=${r1.covered}/3 | run2 requests=${sent.length - sent1} rows=${rows2 - rows1} | job_run ok=${job?.ok} ms=${job?.endedAt ? job.endedAt.getTime() - job.startedAt.getTime() : 'n/a'}`);
    expect([r1.requests['api.bseindia.com'], r1.requests['www.bseindia.com'], r1.nOut, quarters.length, r1.covered]).toEqual([3, 24, 24, 24, 3]);
    expect([sent.length - sent1, rows2 - rows1, r2.plan.items.length]).toEqual([0, 0, 0]);
    expect(job).toMatchObject({ ok: true, nIn: 3, nOut: 24 });
    expect(job!.endedAt).not.toBeNull();
  });
});
