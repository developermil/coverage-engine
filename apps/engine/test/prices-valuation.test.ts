import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import type { MetricRow } from '../src/metrics/repo.ts';
import { parseBhavcopyPrices } from '../src/prices/bhavcopy.ts';
import { ingestPrices } from '../src/prices/ingest.ts';
import { MemoryPriceRepo } from '../src/prices/memory-repo.ts';
import { runValuation, ttmEps } from '../src/valuation/valuation.ts';

// B-08: BSE bhavcopy → price_daily; P/E = close / TTM diluted EPS; market cap = close × paid-up capital / face value.
const BHAV = readFileSync(new URL('./fixtures/bse/bhavcopy-20261019.csv', import.meta.url), 'utf8');
const STOCKS = [
  { id: 1, bseCode: '500096' }, // DABUR
  { id: 2, bseCode: '532500' }, // MARUTI
  { id: 3, bseCode: '999999' }, // not in the file
];
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const m = (stockId: number, periodEnd: string, metricName: MetricRow['metricName'], value: number): MetricRow => ({
  stockId, periodEnd: d(periodEnd), metricName, value, unit: metricName === 'paid_up_equity_capital' ? 'INR' : 'INR/share', sourceDocId: 9, method: 'xbrl',
});

describe('bhavcopy prices (B-08)', () => {
  it('reads close + volume for CM/STK rows, with the trade date', () => {
    const p = parseBhavcopyPrices(BHAV);
    expect(p.date).toBe('2026-10-19');
    expect(p.rows.get('500096')).toEqual({ close: 377.85, volume: 745692 });
    expect(p.rows.get('532500')).toEqual({ close: 11482.5, volume: 9657 });
  });

  it('ingest is idempotent: the second run inserts 0', async () => {
    const repo = new MemoryPriceRepo();
    const source = { fetchBhavcopy: async () => ({ day: '20261019', text: BHAV }) };
    const a = await ingestPrices({ source, stocks: STOCKS, repo, asOf: d('2026-10-19') });
    expect(a).toEqual({ date: '2026-10-19', matched: 2, inserted: 2, missing: ['999999'] });
    const b = await ingestPrices({ source, stocks: STOCKS, repo, asOf: d('2026-10-19') });
    expect(b.inserted).toBe(0);
    expect(repo.rows).toHaveLength(2);
  });
});

describe('TTM diluted EPS (B-08)', () => {
  const quarters = [
    m(1, '2025-06-30', 'eps_diluted', 2), m(1, '2025-09-30', 'eps_diluted', 3), m(1, '2025-12-31', 'eps_diluted', 4),
    m(1, '2026-03-31', 'eps_diluted', 5), m(1, '2026-06-30', 'eps_diluted', 6),
  ];

  it('latest period is a fiscal year end → the FY (4-quarter context) figure', () => {
    const rows = [...quarters, m(1, '2026-03-31', 'eps_diluted_fy', 14.1)];
    expect(ttmEps(rows, d('2026-06-15'))).toEqual({ value: 14.1, periodEnd: '2026-03-31', basis: 'fy', sourceDocId: 9 });
  });

  it('otherwise → sum of the last 4 quarters', () => {
    const rows = [...quarters, m(1, '2026-03-31', 'eps_diluted_fy', 14.1)];
    expect(ttmEps(rows, d('2026-07-15'))).toEqual({ value: 3 + 4 + 5 + 6, periodEnd: '2026-06-30', basis: 'sum4q', sourceDocId: 9 });
  });

  it('a gap in the last 4 quarters → no TTM', () => {
    const rows = quarters.filter((q) => q.periodEnd.toISOString() !== '2025-12-31T00:00:00.000Z');
    expect(ttmEps(rows, d('2026-07-15'))).toBeUndefined();
  });

  it('only periods ended on or before the date count', () => {
    expect(ttmEps(quarters.slice(0, 3), d('2025-12-30'))).toBeUndefined();
  });
});

describe('valuation run (B-08)', () => {
  it('writes pe_ttm and market_cap, method computed; skips stocks without a price or TTM', async () => {
    const metrics = new MemoryMetricRepo();
    await metrics.upsertMetrics([
      m(2, '2026-03-31', 'eps_diluted', 116.38), m(2, '2026-03-31', 'eps_diluted_fy', 466.9), m(2, '2026-03-31', 'paid_up_equity_capital', 1572000000), m(2, '2026-03-31', 'face_value', 5),
      m(1, '2026-03-31', 'eps_diluted', 2.07), // DABUR: no FY figure and no 4 quarters
    ]);
    const prices = new MemoryPriceRepo();
    await prices.insertPrices([{ stockId: 2, date: d('2026-06-01'), close: 12000, volume: 1 }, { stockId: 1, date: d('2026-06-01'), close: 500, volume: 1 }]);
    const r = await runValuation({ metrics, prices, stockIds: [1, 2, 3], date: d('2026-06-01') });
    expect(r.written).toBe(1);
    expect(r.skipped).toEqual([{ stockId: 1, reason: 'no TTM EPS' }, { stockId: 3, reason: 'no price on 2026-06-01' }]);
    const pe = metrics.rows.find((x) => x.metricName === 'pe_ttm')!;
    expect(pe).toMatchObject({ stockId: 2, method: 'computed', unit: 'x', sourceDocId: 9 });
    expect(pe.periodEnd.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    expect(pe.value).toBeCloseTo(12000 / 466.9, 10);
    const mcap = metrics.rows.find((x) => x.metricName === 'market_cap')!;
    expect(mcap).toMatchObject({ stockId: 2, method: 'computed', unit: 'INR', value: 12000 * (1572000000 / 5) });
  });
});
