import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BseSource, type DayPlan, type MarketListing } from '../src/sources/bse.ts';
import { PoliteClient } from '../src/sources/http.ts';
import type { FilingRef, Stock } from '../src/sources/types.ts';
import { type DayMark, lastTradingDay, type MarketSource, planDays, runMarketDiscover, unionCoverage } from '../src/stages/discover.ts';
import { MemoryDiscoverRepo } from '../src/stages/memory-discover-repo.ts';

const FIX = new URL('./fixtures/bse/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIX), 'utf8');
const stock = (id: number, nseSymbol: string, bseCode: string): Stock => ({ id, nseSymbol, bseCode, isin: `INE00000000${id}`, name: nseSymbol, active: true });
const HDFCBANK = stock(1, 'HDFCBANK', '500180');
const BAJFINANCE = stock(2, 'BAJFINANCE', '500034');
const ist = (s: string) => new Date(`${s}+05:30`);
const full = (...days: string[]): DayPlan[] => days.map((day) => ({ day, stopAt: null }));
const OPTS = { maxPages: 40, overlapMs: 0 };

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

// 23 Oct has two pages of rows; every other day answers `{}`.
const pages = (url: string) => {
  const q = new URL(url).searchParams;
  return new Response(q.get('strPrevDate') === '20261023' ? fixture(`ann-all-p${q.get('pageno')}.json`) : '{}');
};
const asked = (calls: string[]) =>
  calls.map((u) => new URL(u).searchParams).map((q) => [q.get('strPrevDate'), q.get('strToDate'), q.get('pageno')].join(' '));

describe('BSE market-wide announcement list (B-31, D31/D32)', () => {
  it('asks one IST day at a time in plan order, pages through all scrips and keeps only watchlist rows', async () => {
    const h = client(pages);
    const r = await new BseSource(h.http).listMarketFilings([HDFCBANK, BAJFINANCE], full('20261024', '20261023', '20261022'), OPTS);
    expect(asked(h.calls)).toEqual(['20261024 20261024 1', '20261023 20261023 1', '20261023 20261023 2', '20261022 20261022 1']);
    const q = new URL(h.calls[0]!).searchParams;
    expect([q.get('strScrip'), q.get('strCat')]).toEqual(['', '-1']);
    expect(r).toMatchObject({ pages: 4, rowsSeen: 5, pending: [] });
    expect(r.days.map((d) => [d.day, d.pages, d.rowCount, d.empty, d.complete, d.newest?.id ?? null])).toEqual([
      ['20261024', 1, 0, true, true, null],
      ['20261023', 2, 5, false, true, 'm-0001'],
      ['20261022', 1, 0, true, true, null],
    ]);
    expect(r.days[1]!.newest!.at).toEqual(ist('2026-10-23T18:01:00.500'));
    expect(r.refs.map((x) => [x.sourceId, x.stockId, x.docType])).toEqual([
      ['m-0001', 1, 'RESULTS'],
      ['m-0003', 2, 'TRANSCRIPT'],
      ['m-0005', 1, 'OTHER'],
    ]);
    expect(r.refs[1]!.url).toContain('/AttachHis/m0003.pdf');
  });

  // Q1 (25 Oct): `--save <rows.json>` writes the raw rows the listing already fetched (all scrips, HEADLINE included); 0 extra requests.
  it('keeps every raw row it fetched, all scrips with HEADLINE, for --save, without an extra request', async () => {
    const h = client(pages);
    const r = await new BseSource(h.http).listMarketFilings([HDFCBANK], full('20261024', '20261023'), OPTS);
    expect(h.calls).toHaveLength(3);
    expect(r.raw).toHaveLength(5); // 5 rows on 23 Oct, of every scrip, not only the watchlist's
    expect(r.raw!.map((x) => x.NEWSID)).toEqual(['m-0001', 'm-0002', 'm-0003', 'm-0004', 'm-0005']);
    expect(r.raw!.every((x) => 'HEADLINE' in x)).toBe(true);
  });

  it('maps the same row to the same FilingRef as the per-stock listing', async () => {
    const one = fixture('ann-all-p1.json').replace('"ROWCNT":5', '"ROWCNT":3');
    const market = await new BseSource(client(() => new Response(one)).http).listMarketFilings([HDFCBANK], full('20261023'), OPTS);
    const perStock = (await new BseSource(client(() => new Response(one)).http).listFilings(HDFCBANK, ist('2026-10-21T00:00:00'), ist('2026-10-23T12:00:00')))
      .filter((x) => x.sourceId === 'm-0001');
    expect(market.refs.filter((x) => x.sourceId === 'm-0001')).toEqual(perStock);
  });

  it('a day with a mark is paged only until a row older than the mark minus the overlap', async () => {
    const unbounded = (url: string) => {
      const q = new URL(url).searchParams;
      return new Response(fixture(`ann-all-p${q.get('pageno')}.json`).replace('"ROWCNT":5', '"ROWCNT":999'));
    };
    const stopAt = { at: ist('2026-10-23T17:00:00'), id: 'm-0002' };
    const h = client(unbounded);
    const r = await new BseSource(h.http).listMarketFilings([HDFCBANK], [{ day: '20261023', stopAt }], OPTS);
    expect(asked(h.calls)).toEqual(['20261023 20261023 1']); // page 1 already reaches 10:00 < 17:00
    expect(r.days[0]).toMatchObject({ complete: true, newest: { id: 'm-0001' } });

    const h2 = client(unbounded);
    const r2 = await new BseSource(h2.http).listMarketFilings([HDFCBANK], [{ day: '20261023', stopAt }], { maxPages: 40, overlapMs: 8 * 3600_000 });
    expect(asked(h2.calls)).toEqual(['20261023 20261023 1', '20261023 20261023 2']); // 17:00 − 8 h = 09:00; 08:00 on page 2
    expect(r2.days[0]!.complete).toBe(true);
    expect(r2.refs.map((x) => x.sourceId)).toEqual(['m-0001', 'm-0005']);
  });

  it('when the request budget runs out, the day being paged and the later days are pending, not complete, and nothing throws', async () => {
    const big = fixture('ann-all-p1.json').replace('"ROWCNT":5', '"ROWCNT":999');
    const h = client(() => new Response(big));
    const r = await new BseSource(h.http).listMarketFilings([HDFCBANK], full('20261024', '20261023'), { maxPages: 3, overlapMs: 0 });
    expect(h.calls).toHaveLength(3);
    expect(r.days).toEqual([expect.objectContaining({ day: '20261024', pages: 3, complete: false })]);
    expect(r.pending).toEqual(['20261024', '20261023']);
  });

  it('a listing that fails partway keeps the refs of the pages it read and reports those pages; the day stays pending', async () => {
    let n = 0;
    const h = client((url) => {
      n++;
      if (n === 3) return new Response('Access Denied', { status: 403 });
      const q = new URL(url).searchParams;
      return new Response(fixture(`ann-all-p${q.get('pageno')}.json`).replace('"ROWCNT":5', '"ROWCNT":999'));
    });
    const r = await new BseSource(h.http).listMarketFilings([HDFCBANK, BAJFINANCE], full('20261023', '20261022'), OPTS);
    expect(h.calls).toHaveLength(3);
    expect(r.error).toMatch(/403 blocked by api.bseindia.com/);
    expect(r.pages).toBe(2);
    expect(r.days).toEqual([expect.objectContaining({ day: '20261023', pages: 2, complete: false })]);
    expect(r.pending).toEqual(['20261023', '20261022']);
    expect(r.refs.map((x) => x.sourceId)).toEqual(['m-0001', 'm-0003', 'm-0005']);
  });

  it('PoliteClient counts the requests it sent per host, retries included', async () => {
    const h = client((url) => (url.includes('api.') ? pages(url) : new Response('ok')));
    await new BseSource(h.http).listMarketFilings([HDFCBANK], full('20261023'), OPTS);
    await h.http.get('https://www.bseindia.com/x.pdf');
    expect(h.http.requests('api.bseindia.com')).toBe(2);
    expect(h.http.requests('www.bseindia.com')).toBe(1);
  });
});

describe('high-water mark plan (D32)', () => {
  const SAT = ist('2026-10-24T16:00:00');
  const mark = (day: string, at: string | null, completedAt: Date): DayMark => ({ day, newest: at ? { at: ist(at), id: `n-${day}` } : null, completedAt });

  it('the last trading day skips weekends', () => {
    expect(lastTradingDay(SAT)).toBe('20261023');
    expect(lastTradingDay(ist('2026-10-26T08:00:00'))).toBe('20261023'); // Monday
    expect(lastTradingDay(ist('2026-10-27T23:59:00'))).toBe('20261026'); // Tuesday
  });

  it('a cold run covers today and the last trading day, newest first, in full', () => {
    expect(planDays({ now: SAT, marks: [], overlapMs: 600_000 })).toEqual(full('20261024', '20261023'));
  });

  it('a day marked after it ended is skipped; a day marked during itself is paged down to its mark', () => {
    const marks = [mark('20261023', '2026-10-23T23:59:00', SAT), mark('20261024', '2026-10-24T15:50:00', SAT)];
    const later = new Date(SAT.getTime() + 30 * 60_000);
    expect(planDays({ now: later, marks, overlapMs: 600_000 })).toEqual([{ day: '20261024', stopAt: marks[1]!.newest }]);
    // marked at 00:05 on the next day, within the 10 min overlap: still checked once more
    const early = [mark('20261023', '2026-10-23T23:59:00', ist('2026-10-24T00:05:00'))];
    expect(planDays({ now: later, marks: early, overlapMs: 600_000 })).toEqual([{ day: '20261024', stopAt: null }, { day: '20261023', stopAt: early[0]!.newest }]);
  });

  it('days between the oldest mark and today without a mark are listed in full; --since lowers the floor', () => {
    const marks = [mark('20261022', '2026-10-22T23:00:00', ist('2026-10-23T09:00:00'))];
    expect(planDays({ now: SAT, marks, overlapMs: 0 })).toEqual(full('20261024', '20261023'));
    expect(planDays({ now: SAT, marks, since: '20261020', overlapMs: 0 })).toEqual(full('20261024', '20261023', '20261021', '20261020'));
  });
});

describe('market-wide discover stage (B-31, D32)', () => {
  const SAT = ist('2026-10-24T16:00:00');
  const ref = (stockId: number, sourceId: string): FilingRef => ({
    source: 'bse', sourceId, stockId, docType: 'RESULTS', title: sourceId, url: `https://x/${sourceId}.pdf`, filedAt: ist('2026-10-23T10:00:00'),
  });
  const day = (d: string, complete: boolean, newest: string | null) => ({ day: d, pages: 1, rowCount: 10, empty: false, complete, newest: newest ? { at: ist(newest), id: `n-${newest}` } : null });
  const src = (answer: Partial<MarketListing> | Error): MarketSource & { plans: DayPlan[][] } => ({
    name: 'bse',
    plans: [],
    async listMarketFilings(_stocks, plan) {
      this.plans.push(plan);
      if (answer instanceof Error) throw answer;
      return { refs: [], pages: 1, rowsSeen: 10, days: [], pending: [], ...answer };
    },
  });
  const run = (source: MarketSource, repo: MemoryDiscoverRepo, now = SAT) =>
    runMarketDiscover({ source, stocks: [HDFCBANK, BAJFINANCE], repo, now, maxPages: 40, overlapMs: 600_000 });

  it('stores refs, then advances the mark of each completed day; the next run pages down to it', async () => {
    const repo = new MemoryDiscoverRepo();
    const s = src({ refs: [ref(1, 'a'), ref(2, 'b')], days: [day('20261024', true, '2026-10-24T15:00:00'), day('20261023', true, '2026-10-23T23:50:00')] });
    expect(await run(s, repo)).toMatchObject({ ok: true, nIn: 2, nOut: 2, error: null });
    expect(s.plans[0]).toEqual(full('20261024', '20261023'));
    expect(await repo.marks('bse', '20261001')).toEqual([
      { day: '20261024', newest: { at: ist('2026-10-24T15:00:00'), id: 'n-2026-10-24T15:00:00' }, completedAt: SAT },
      { day: '20261023', newest: { at: ist('2026-10-23T23:50:00'), id: 'n-2026-10-23T23:50:00' }, completedAt: SAT },
    ]);
    const second = await run(s, repo, new Date(SAT.getTime() + 30 * 60_000));
    expect(second).toMatchObject({ ok: true, nIn: 2, nOut: 0 }); // idempotent
    expect(s.plans[1]).toEqual([{ day: '20261024', stopAt: { at: ist('2026-10-24T15:00:00'), id: 'n-2026-10-24T15:00:00' } }]);
  });

  it('a day left pending by the budget keeps its old mark; a mark never moves back', async () => {
    const repo = new MemoryDiscoverRepo();
    const old = { at: ist('2026-10-24T15:00:00'), id: 'old' };
    await repo.saveMarks('bse', [{ day: '20261024', newest: old, completedAt: ist('2026-10-24T15:10:00') }]);
    const s = src({ days: [day('20261024', true, '2026-10-24T14:00:00'), day('20261023', false, '2026-10-23T23:00:00')], pending: ['20261023'] });
    const r = await runMarketDiscover({ source: s, stocks: [HDFCBANK], repo, now: SAT, since: '20261023', maxPages: 40, overlapMs: 0 });
    expect(r).toMatchObject({ ok: true, pending: ['20261023'], error: 'request budget 40 reached; pending days 20261023' });
    expect(await repo.marks('bse', '20261001')).toEqual([{ day: '20261024', newest: old, completedAt: SAT }]);
  });

  it('a listing that failed partway stores the refs it read, fails the job and moves no mark of the failed day', async () => {
    const repo = new MemoryDiscoverRepo();
    const s = src({ refs: [ref(1, 'a')], pages: 2, days: [day('20261024', true, '2026-10-24T15:00:00'), day('20261023', false, '2026-10-23T23:00:00')], pending: ['20261023'], error: '403 blocked by api.bseindia.com' });
    const r = await run(s, repo);
    expect(r).toMatchObject({ ok: false, nIn: 1, nOut: 1, pages: 2 });
    expect(r.error).toBe('market-wide: 403 blocked by api.bseindia.com (after 2 pages; 1 refs kept; pending days 20261023)');
    expect(repo.documents).toHaveLength(1);
    expect((await repo.marks('bse', '20261001')).map((m) => m.day)).toEqual(['20261024']);
  });

  it('a failed market-wide listing fails the job, writes nothing and moves no mark', async () => {
    const repo = new MemoryDiscoverRepo();
    const r = await run(src(new Error('403 blocked by api.bseindia.com')), repo);
    expect(r).toMatchObject({ ok: false, nIn: 0, nOut: 0 });
    expect(repo.jobRuns[0]!.error).toMatch(/market-wide: 403 blocked/);
    expect(repo.documents).toHaveLength(0);
    expect(await repo.marks('bse', '00000000')).toEqual([]);
  });
});

describe('D35: NSE + BSE union vs the per-stock BSE listing (--compare)', () => {
  const at = (hm: string) => ist(`2026-10-23T${hm}:00`);

  it('a BSE filing counts as listed when stored from BSE, or matched one-to-one by a stored NSE doc of the stock within 15 min', () => {
    const perStock = [
      { sourceId: 'b1', filedAt: at('10:00') }, // stored from BSE's cross-check
      { sourceId: 'b2', filedAt: at('11:00') }, // NSE copy 4 min later
      { sourceId: 'b3', filedAt: at('11:01') }, // the same NSE copy can't cover a second BSE filing
      { sourceId: 'b4', filedAt: at('15:00') }, // NSE copy 16 min later: too far
    ];
    const r = unionCoverage(perStock, new Set(['b1']), [at('11:04'), at('15:16')]);
    expect(r).toEqual({ viaBse: 1, viaNse: 1, missed: [perStock[2], perStock[3]] });
  });

  it('a stored BSE row is matched by id even when an NSE copy is also near (the NSE copy stays free for another filing)', () => {
    const perStock = [{ sourceId: 'b1', filedAt: at('10:00') }, { sourceId: 'b2', filedAt: at('10:02') }];
    expect(unionCoverage(perStock, new Set(['b1']), [at('10:01')])).toEqual({ viaBse: 1, viaNse: 1, missed: [] });
  });
});
