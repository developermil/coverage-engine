import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BseSource } from '../src/sources/bse.ts';
import { PoliteClient } from '../src/sources/http.ts';
import type { FilingRef, Stock } from '../src/sources/types.ts';
import { type MarketSource, runMarketDiscover } from '../src/stages/discover.ts';
import { MemoryDiscoverRepo } from '../src/stages/memory-discover-repo.ts';

const FIX = new URL('./fixtures/bse/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIX), 'utf8');
const stock = (id: number, nseSymbol: string, bseCode: string): Stock => ({ id, nseSymbol, bseCode, isin: `INE00000000${id}`, name: nseSymbol, active: true });
const HDFCBANK = stock(1, 'HDFCBANK', '500180');
const BAJFINANCE = stock(2, 'BAJFINANCE', '500034');

function client(responder: (url: string) => Response) {
  let now = 0;
  const calls: string[] = [];
  const http = new PoliteClient({
    userAgent: 'coverage-engine/test',
    minIntervalMs: 2000,
    hostIntervalMs: { 'api.bseindia.com': 5000 },
    retries: 0,
    backoffMs: 1000,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    fetch: async (input) => {
      calls.push(String(input));
      return responder(String(input));
    },
  });
  return { http, calls };
}

// 23 Oct has two pages of rows; every other day answers `{}`, as BSE did for a multi-day window (probe 2026-10-24).
const pages = (url: string) => {
  const q = new URL(url).searchParams;
  return new Response(q.get('strPrevDate') === '20261023' ? fixture(`ann-all-p${q.get('pageno')}.json`) : '{}');
};

describe('BSE market-wide announcement list (B-31, D31)', () => {
  it('asks one IST day at a time, pages through all scrips and keeps only watchlist rows', async () => {
    const h = client(pages);
    const r = await new BseSource(h.http).listMarketFilings([HDFCBANK, BAJFINANCE], new Date('2026-10-21T00:00:00+05:30'), new Date('2026-10-24T12:00:00+05:30'));
    const asked = h.calls.map((u) => new URL(u).searchParams).map((q) => [q.get('strPrevDate'), q.get('strToDate'), q.get('pageno')].join(' '));
    expect(asked).toEqual(['20261024 20261024 1', '20261023 20261023 1', '20261023 20261023 2', '20261022 20261022 1', '20261021 20261021 1']);
    const q = new URL(h.calls[0]!).searchParams;
    expect([q.get('strScrip'), q.get('strCat')]).toEqual(['', '-1']);
    expect(r).toMatchObject({ pages: 5, rowsSeen: 5, rowCount: 5 });
    expect(r.days).toEqual([
      { day: '20261024', pages: 1, rowCount: 0, empty: true },
      { day: '20261023', pages: 2, rowCount: 5, empty: false },
      { day: '20261022', pages: 1, rowCount: 0, empty: true },
      { day: '20261021', pages: 1, rowCount: 0, empty: true },
    ]);
    expect(r.refs.map((x) => [x.sourceId, x.stockId, x.docType])).toEqual([
      ['m-0001', 1, 'RESULTS'],
      ['m-0003', 2, 'TRANSCRIPT'],
      ['m-0005', 1, 'OTHER'],
    ]);
    expect(r.refs[1]!.url).toContain('/AttachHis/m0003.pdf');
  });

  it('maps the same row to the same FilingRef as the per-stock listing', async () => {
    const one = fixture('ann-all-p1.json').replace('"ROWCNT":5', '"ROWCNT":3');
    const day = new Date('2026-10-23T12:00:00+05:30');
    const market = await new BseSource(client(() => new Response(one)).http).listMarketFilings([HDFCBANK], new Date('2026-10-23T00:00:00+05:30'), day);
    const perStock = (await new BseSource(client(() => new Response(one)).http).listFilings(HDFCBANK, new Date('2026-10-21T00:00:00+05:30'), day))
      .filter((x) => x.sourceId === 'm-0001');
    expect(market.refs.filter((x) => x.sourceId === 'm-0001')).toEqual(perStock);
  });

  it('stops at the page cap and says so instead of returning a partial list silently', async () => {
    const big = fixture('ann-all-p1.json').replace('"ROWCNT":5', '"ROWCNT":999');
    const h = client(() => new Response(big));
    await expect(new BseSource(h.http).listMarketFilings([HDFCBANK], new Date('2026-10-21T00:00:00+05:30'), new Date('2026-10-24T12:00:00+05:30'), { maxPages: 3 })).rejects.toThrow(
      'page cap 3 reached on 20261024: 9 of 999+ rows',
    );
    expect(h.calls).toHaveLength(3);
  });

  it('PoliteClient counts the requests it sent per host, retries included', async () => {
    const h = client((url) => (url.includes('api.') ? pages(url) : new Response('ok')));
    await new BseSource(h.http).listMarketFilings([HDFCBANK], new Date('2026-10-23T00:00:00+05:30'), new Date('2026-10-23T12:00:00+05:30'));
    await h.http.get('https://www.bseindia.com/x.pdf');
    expect(h.http.requests('api.bseindia.com')).toBe(2);
    expect(h.http.requests('www.bseindia.com')).toBe(1);
  });
});

describe('market-wide discover stage (B-31)', () => {
  const since = new Date('2026-10-21T00:00:00+05:30');
  const ref = (stockId: number, sourceId: string): FilingRef => ({
    source: 'bse', sourceId, stockId, docType: 'RESULTS', title: sourceId, url: `https://x/${sourceId}.pdf`, filedAt: new Date('2026-10-22T10:00:00Z'),
  });
  const src = (refs: FilingRef[] | Error): MarketSource & { calls: number } => ({
    calls: 0,
    async listMarketFilings() {
      this.calls++;
      if (refs instanceof Error) throw refs;
      return { refs, pages: 1, rowsSeen: 10, rowCount: 10, days: [] };
    },
  });

  it('one market-wide listing for all stocks; inserts and is idempotent', async () => {
    const repo = new MemoryDiscoverRepo();
    const s = src([ref(1, 'a'), ref(2, 'b'), ref(1, 'c')]);
    const first = await runMarketDiscover({ source: s, stocks: [HDFCBANK, BAJFINANCE], repo, since });
    expect(first).toMatchObject({ ok: true, nIn: 3, nOut: 3, pages: 1, rowsSeen: 10 });
    const second = await runMarketDiscover({ source: s, stocks: [HDFCBANK, BAJFINANCE], repo, since });
    expect(second).toMatchObject({ ok: true, nIn: 3, nOut: 0 });
    expect(s.calls).toBe(2);
    expect(repo.jobRuns.map((j) => j.stage)).toEqual(['discover', 'discover']);
  });

  it('a failed market-wide listing fails the job and writes nothing', async () => {
    const repo = new MemoryDiscoverRepo();
    const r = await runMarketDiscover({ source: src(new Error('403 blocked by api.bseindia.com')), stocks: [HDFCBANK], repo, since });
    expect(r).toMatchObject({ ok: false, nIn: 0, nOut: 0 });
    expect(repo.jobRuns[0]!.error).toMatch(/market-wide: 403 blocked/);
    expect(repo.documents).toHaveLength(0);
  });
});
