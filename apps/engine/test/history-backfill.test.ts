import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import { BseSource, type XbrlQuarter } from '../src/sources/bse.ts';
import { BlockStop, noCooldown, PoliteClient, SourceBlockedError } from '../src/sources/http.ts';
import { lastQuarterEnds, planHistory, runHistoryBackfill, splitPlan, type HistoryRepo, type HistoryStock, type ListCache, type SkipLedger } from '../src/stages/history-backfill.ts';
import { MemoryJobLog } from '../src/stages/job-log.ts';
import type { XbrlBseSource } from '../src/stages/xbrl-fetch.ts';

const NOW = new Date('2026-10-26T15:00:00+05:30');
const CIPLA = readFileSync(new URL('./fixtures/xbrl/cipla-q2fy25-consolidated.xml', import.meta.url), 'utf8');
const QSTART: Record<string, string> = { '03-31': '01-01', '06-30': '04-01', '09-30': '07-01', '12-31': '10-01' };
/** The real CIPLA Q2 FY25 instance moved to another quarter (current-quarter contexts only), so each quarter parses as its own. */
const xbrlFor = (end: string) => CIPLA.replaceAll('2024-09-30', end).replaceAll('2024-07-01', `${end.slice(0, 4)}-${QSTART[end.slice(5)]}`);
const ENDS = lastQuarterEnds(NOW, 10); // 2026-09-30 … 2024-06-30

class MemoryHistoryRepo extends MemoryJobLog implements HistoryRepo {
  private readonly metrics: MemoryMetricRepo;
  constructor(metrics: MemoryMetricRepo) {
    super();
    this.metrics = metrics;
  }
  async storedXbrlQuarters(ids: number[]) {
    const m = new Map<number, Set<string>>();
    for (const r of this.metrics.rows) if (r.method === 'xbrl' && ids.includes(r.stockId)) (m.get(r.stockId) ?? m.set(r.stockId, new Set()).get(r.stockId)!).add(r.periodEnd.toISOString().slice(0, 10));
    return m;
  }
}
const listCache = (): ListCache & { map: Map<string, XbrlQuarter[]> } => {
  const map = new Map<string, XbrlQuarter[]>();
  return { map, get: (c) => map.get(c) ?? null, put: (c, q) => void map.set(c, q) };
};
const ledger = (): SkipLedger => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k), set: (k, r) => void m.set(k, r) };
};
const stocks = (n: number): HistoryStock[] => Array.from({ length: n }, (_, i) => ({ stockId: i + 1, name: `S${i + 1}`, bseCode: String(500100 + i), sector: 'Pharmaceuticals' }));

/** A BSE fake that lists `listed` quarter ends for every scrip and serves each as its own XBRL; counts requests by host. */
function fakeBse(listed = ENDS, o: { blockOnWww?: number } = {}) {
  const log: string[] = [];
  const bse: XbrlBseSource = {
    async listResultsXbrl(code) {
      log.push('api.bseindia.com');
      return listed.map((e) => ({ quarterCode: e, periodEnd: e, filedAt: new Date(`${e}T00:00:00Z`), url: `https://www.bseindia.com/XBRLFILES/${code}_${e}.xml`, ixbrlUrl: null, standalone: null }));
    },
    async downloadXbrl(q) {
      log.push('www.bseindia.com');
      if (o.blockOnWww && log.filter((h) => h === 'www.bseindia.com').length === o.blockOnWww) throw new SourceBlockedError(403, q.url, '403 blocked by www.bseindia.com', 'ref1');
      return xbrlFor(/_(\d{4}-\d{2}-\d{2})\.xml$/.exec(q.url)![1]!);
    },
  };
  return { bse, log, api: () => log.filter((h) => h.startsWith('api')).length, www: () => log.filter((h) => h.startsWith('www')).length };
}

function setup(n: number) {
  const metrics = new MemoryMetricRepo();
  return { metrics, repo: new MemoryHistoryRepo(metrics), lists: listCache(), skips: ledger(), list: stocks(n) };
}
const run = (s: ReturnType<typeof setup>, bse: XbrlBseSource, extra: Partial<Parameters<typeof runHistoryBackfill>[0]> = {}) =>
  runHistoryBackfill({ repo: s.repo, metrics: s.metrics, bse, stocks: s.list, quarters: 8, now: NOW, lists: s.lists, skips: s.skips, maxApi: 100, maxWww: 1000, log: () => {}, ...extra });

describe('ce backfill-history (B-20, D74)', () => {
  it('quarter ends before the IST day, newest first', () => {
    expect(lastQuarterEnds(NOW, 3)).toEqual(['2026-09-30', '2026-06-30', '2026-03-31']);
    expect(lastQuarterEnds(new Date('2026-10-01T00:10:00+05:30'), 1)).toEqual(['2026-09-30']);
    expect(lastQuarterEnds(new Date('2026-09-30T23:00:00+05:30'), 1)).toEqual(['2026-06-30']);
  });

  it('N stocks × 8 quarters on an empty database = N list requests + 8N files; all 8 quarters stored per stock', async () => {
    const s = setup(5);
    const f = fakeBse();
    const dry = await run(s, f.bse, { dryRun: true });
    expect([dry.plan.apiRequests, dry.plan.wwwRequests, f.log.length]).toEqual([5, 40, 0]);
    const r = await run(s, f.bse);
    expect([f.api(), f.www(), r.nOut, r.covered]).toEqual([5, 40, 40, 5]);
    expect(r.requests).toEqual({ 'api.bseindia.com': 5, 'www.bseindia.com': 40 });
    for (const st of s.list) expect((await s.repo.storedXbrlQuarters([st.stockId])).get(st.stockId)!.size).toBe(8);
    expect(s.repo.jobRuns[0]).toMatchObject({ stage: 'backfill-history', ok: true, nIn: 5, nOut: 40 });
  });

  it('resume: a re-run the same day and a run the next day fetch 0 (count asserted)', async () => {
    const s = setup(5);
    await run(s, fakeBse().bse);
    const again = fakeBse();
    const r2 = await run(s, again.bse);
    const nextDay = fakeBse();
    const r3 = await run({ ...s, lists: listCache() }, nextDay.bse, { now: new Date('2026-10-27T15:00:00+05:30') });
    expect([again.log.length, r2.plan.items.length, nextDay.log.length, r3.covered]).toEqual([0, 0, 0, 5]);
  });

  it('resume after a partial run fetches only the missing quarters; the newest quarter not filed yet takes the next older one', async () => {
    const s = setup(2);
    await run(s, fakeBse().bse, { maxWww: 11 }); // stock 1: 8 files, stock 2: 3 (in some order)
    const stored = [...(await s.repo.storedXbrlQuarters([1, 2])).values()].reduce((n, q) => n + q.size, 0);
    expect(stored).toBe(11);
    const f = fakeBse(ENDS.slice(1)); // a fresh day: Sep-2026 not listed yet
    const r = await run({ ...s, lists: listCache() }, f.bse, { now: new Date('2026-10-27T15:00:00+05:30') });
    expect(r.covered).toBe(2);
    expect(f.api()).toBeLessThanOrEqual(2);
    expect(r.outcomes.filter((o) => o.status === 'ingested').length).toBe(f.www());
  });

  it('caps: a request over --max-api / --max-www is not sent; its quarters are capped and named in the job error', async () => {
    const s = setup(5);
    const f = fakeBse();
    const r = await run(s, f.bse, { maxApi: 2, maxWww: 10 });
    expect([f.api(), f.www()]).toEqual([2, 10]);
    expect(r.outcomes.filter((o) => o.status === 'capped').length).toBe(5 * 8 - 10);
    expect(r.ok).toBe(false);
    expect(s.repo.jobRuns[0]!.error).toMatch(/quarter\(s\) not fetched: .*capped \((api|www)\.bseindia\.com cap/);
  });

  it('a 403 stops every worker: nothing more is sent, the job is logged, the block is thrown', async () => {
    const s = setup(5);
    const f = fakeBse(ENDS, { blockOnWww: 3 });
    await expect(run(s, f.bse, { concurrency: 3 })).rejects.toBeInstanceOf(SourceBlockedError);
    const sentAfter = f.log.length;
    expect(f.www()).toBe(3);
    expect(f.api()).toBeLessThanOrEqual(3); // lists already in flight when the 403 came
    expect(s.repo.jobRuns[0]).toMatchObject({ stage: 'backfill-history', ok: false });
    expect(s.repo.jobRuns[0]!.error).toMatch(/403/);
    expect(f.log.length).toBe(sentAfter);
  });

  it('a parser skip is kept in the ledger and not fetched again', async () => {
    const s = setup(1);
    const f = fakeBse();
    const bad: XbrlBseSource = { ...f.bse, downloadXbrl: async (q) => (q.url.includes('2025-03-31') ? '<xbrl>not results</xbrl>' : f.bse.downloadXbrl(q)) };
    const r1 = await run(s, bad);
    expect(r1.outcomes.find((o) => o.periodEnd === '2025-03-31')?.status).toBe('skipped');
    const again = fakeBse();
    await run(s, again.bse);
    expect(again.www()).toBe(0);
  });

  it('per-host rate never exceeded with concurrency 3 through the real PoliteClient + BseSource (asserted from the client log)', async () => {
    // virtual clock: sleeps resolve in time order, one per macrotask, so concurrent queues interleave as they would live
    let now = Date.parse('2026-10-26T17:00:00Z');
    const timers: { at: number; resolve: () => void }[] = [];
    const sleep = (ms: number) => new Promise<void>((resolve) => timers.push({ at: now + ms, resolve }));
    let running = true;
    const pump = () => {
      if (!running) return;
      timers.sort((a, b) => a.at - b.at);
      const t = timers.shift();
      if (t) {
        now = Math.max(now, t.at);
        t.resolve();
      }
      setImmediate(pump);
    };
    pump();
    const list = readFileSync(new URL('./fixtures/bse/xbrl-list-539437-20261025.json', import.meta.url), 'utf8');
    const sent: { host: string; at: number }[] = [];
    const http = new PoliteClient({
      userAgent: 'coverage-engine/0.1 (equity research filings monitor; <=0.5 req/s)',
      minIntervalMs: 2000, hostIntervalMs: { 'api.bseindia.com': 5000, 'www.bseindia.com': 2000 }, retries: 0, backoffMs: 1000,
      ...noCooldown(new BlockStop()), now: () => now, sleep, log: () => {},
      fetch: async (input) => {
        const u = new URL(String(input));
        sent.push({ host: u.host, at: now });
        return new Response(u.host === 'api.bseindia.com' ? list : xbrlFor('2026-06-30'));
      },
    });
    const s = setup(4);
    s.list.forEach((x) => (x.sector = 'Pharmaceuticals'));
    const r = await run(s, new BseSource(http), { concurrency: 3, quarters: 2, maxWww: 6 });
    running = false;
    expect([http.requests('api.bseindia.com'), http.requests('www.bseindia.com')]).toEqual([4, 6]);
    expect(r.requests).toEqual({ 'api.bseindia.com': 4, 'www.bseindia.com': 6 });
    const gaps = (xs: number[]) => xs.slice(1).map((t, i) => t - xs[i]!);
    const at = (h?: string) => sent.filter((x) => !h || x.host === h).map((x) => x.at);
    expect(Math.min(...gaps(at('api.bseindia.com')))).toBeGreaterThanOrEqual(5000);
    expect(Math.min(...gaps(at('www.bseindia.com')))).toBeGreaterThanOrEqual(2000);
    expect(Math.min(...gaps(at()))).toBeGreaterThanOrEqual(2000); // the source's 0.5 req/s across hosts
    // concurrency overlaps the two queues: less wall time than sending one after the other
    const wall = at().at(-1)! - at()[0]!;
    expect(wall).toBeLessThan(4 * 5000 + 6 * 2000);
  });
});

describe('backfill-history run groups (night split)', () => {
  it('splits the plan into N groups of near-equal size, spreading the lenders so each group has the same worst case', () => {
    const list = stocks(10).map((s, i) => ({ ...s, sector: i < 4 ? 'Private Sector Bank' : 'Stockbroking & Allied' }));
    const plan = planHistory({ stocks: list, stored: new Map(), quarters: 8, now: NOW, lists: listCache(), skips: ledger() });
    const groups = splitPlan(plan, 2);
    expect(groups.map((g) => g.items.length)).toEqual([5, 5]);
    expect(groups.map((g) => [g.api, g.www, g.standaloneMax])).toEqual([
      [5, 40, 16],
      [5, 40, 16],
    ]);
    expect(groups.flatMap((g) => g.items.map((i) => i.stock.name)).sort()).toEqual(list.map((s) => s.name).sort());
  });
});

describe('backfill-history: pre-Integrated quarters from the saved NSE results list (night 26 Oct, 11 BSE 404s)', () => {
  const NSE = 'https://nsearchives.nseindia.com/corporate/xbrl';
  const nseList = [
    { symbol: 'S1', consolidated: true, periodEnd: '2024-12-31', filedAt: null, xbrlUrl: `${NSE}/BANKING_1_cons_2024-12-31.xml` },
    { symbol: 'S1', consolidated: false, periodEnd: '2024-12-31', filedAt: null, xbrlUrl: `${NSE}/BANKING_1_std_2024-12-31.xml` },
  ];
  const fakeNse = () => {
    const urls: string[] = [];
    return { urls, list: nseList, download: async (url: string) => (urls.push(url), xbrlFor(/_(\d{4}-\d{2}-\d{2})\.xml$/.exec(url)![1]!)) };
  };

  it('a stock-quarter in the saved NSE list is fetched from nsearchives (consolidated first), not from BSE; planned and counted apart', async () => {
    const s = setup(1);
    const f = fakeBse();
    const nse = fakeNse();
    const dry = await run(s, f.bse, { nse, dryRun: true });
    expect([dry.plan.wwwRequests, dry.plan.nseRequests]).toEqual([7, 1]);
    const r = await run(s, f.bse, { nse });
    expect([f.www(), nse.urls]).toEqual([7, [`${NSE}/BANKING_1_cons_2024-12-31.xml`]]);
    expect(r.requests['nsearchives.nseindia.com']).toBe(1);
    expect(r.covered).toBe(1);
  });

  it('an Integrated Filing name on BSE is still fetched from BSE even when NSE lists the quarter', async () => {
    const s = setup(1);
    const f = fakeBse();
    const ifBse: XbrlBseSource = {
      listResultsXbrl: async (c) => (await f.bse.listResultsXbrl(c)).map((q) => ({ ...q, url: q.url.replace('/XBRLFILES/', '/XBRLFILES/IFBankingDuplicateUploadDocument/') })),
      downloadXbrl: (q) => f.bse.downloadXbrl(q),
    };
    const nse = fakeNse();
    await run(s, ifBse, { nse });
    expect([f.www(), nse.urls.length]).toEqual([8, 0]);
  });

  it('a skipped file is saved for diagnosis (the night kept none of its 8)', async () => {
    const s = setup(1);
    const f = fakeBse();
    const saved: string[] = [];
    const bad: XbrlBseSource = { ...f.bse, downloadXbrl: async (q) => (q.url.includes('2025-03-31') ? '<xbrl>not results</xbrl>' : f.bse.downloadXbrl(q)) };
    await run(s, bad, { saveSkipped: (name, text) => void saved.push(`${name}:${text.length}`) });
    expect(saved).toEqual(['500100-2025-03-31.xml:24']);
  });
});
