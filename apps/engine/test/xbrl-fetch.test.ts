import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import { parseXbrlList } from '../src/sources/bse.ts';
import { BseBudgetError } from '../src/sources/bse-budget.ts';
import { SourceBlockedError } from '../src/sources/http.ts';
import { MemoryXbrlFetchRepo } from '../src/stages/memory-xbrl-fetch-repo.ts';
import { ixbrlToInstance } from '../src/xbrl/ixbrl.ts';
import { fetchQuarterXbrl, quarterEndBefore, runXbrlFetch, type XbrlBseSource } from '../src/stages/xbrl-fetch.ts';

const load = (p: string) => readFileSync(new URL(`./fixtures/xbrl/${p}`, import.meta.url), 'utf8');
const HDFC = load('bfsi/hdfcbank-2024-12-31-consolidated.xml');
const CIPLA = load('cipla-q2fy25-consolidated.xml');
const ICICI = load('bfsi/icicibank-2024-12-31-consolidated.xml');

/** Fakes that count every request they would send, by host. */
function sources(o: { bseLists?: Record<string, { periodEnd: string; url: string; standalone?: { url: string; ixbrlUrl: string | null } | null }[]>; bseFiles?: Record<string, string | Error> } = {}) {
  const requests: string[] = [];
  const bse: XbrlBseSource = {
    async listResultsXbrl(code) {
      requests.push('api.bseindia.com');
      return (o.bseLists?.[code] ?? []).map((q) => ({ quarterCode: 'x', filedAt: new Date(), ixbrlUrl: null, standalone: null, ...q }));
    },
    async downloadXbrl(q) {
      requests.push('www.bseindia.com');
      const f = o.bseFiles?.[q.url];
      if (f === undefined) throw new Error(`HTTP 404 for ${q.url}`);
      if (f instanceof Error) throw f;
      return f;
    },
  };
  return { bse, requests };
}

function repoWith(docs: { symbol: string; bse: string; filedAt: string; sector?: string }[]) {
  const repo = new MemoryXbrlFetchRepo();
  const ids = new Map<string, number>();
  for (const d of docs) repo.add({ stockId: ids.get(d.symbol) ?? ids.set(d.symbol, ids.size + 1).get(d.symbol)!, nseSymbol: d.symbol, bseCode: d.bse, sector: d.sector ?? null, url: `https://x/${d.symbol}.pdf`, filedAt: new Date(d.filedAt) });
  return repo;
}

describe('quarterEndBefore', () => {
  it('is the last quarter end before the IST filing day', () => {
    expect(quarterEndBefore(new Date('2025-01-18T10:00:00+05:30'))).toBe('2024-12-31');
    expect(quarterEndBefore(new Date('2024-10-30T23:30:00+05:30'))).toBe('2024-09-30');
    expect(quarterEndBefore(new Date('2026-05-02T09:00:00+05:30'))).toBe('2026-03-31');
    expect(quarterEndBefore(new Date('2026-07-01T00:10:00+05:30'))).toBe('2026-06-30'); // 30 Jun 18:40 UTC = 1 Jul IST
  });
});

describe('xbrl fetch stage (B-07b)', () => {
  const docs = [
    { symbol: 'HDFCBANK', bse: '500180', filedAt: '2025-01-18T15:00:00+05:30' },
    { symbol: 'CIPLA', bse: '500087', filedAt: '2024-10-29T16:00:00+05:30' },
  ];
  const files = () =>
    sources({
      bseLists: {
        '500180': [{ periodEnd: '2024-12-31', url: 'https://www.bseindia.com/XBRLFILES/hdfc.xml' }],
        '500087': [{ periodEnd: '2024-09-30', url: 'https://www.bseindia.com/XBRLFILES/cipla.xml' }, { periodEnd: '2024-06-30', url: 'https://www.bseindia.com/XBRLFILES/old.xml' }],
      },
      bseFiles: { 'https://www.bseindia.com/XBRLFILES/hdfc.xml': HDFC, 'https://www.bseindia.com/XBRLFILES/cipla.xml': CIPLA },
    });

  it('fetches each new RESULTS filing XBRL once from BSE (D57), into xbrl metric rows; a re-run fetches 0 and inserts 0', async () => {
    const repo = repoWith(docs);
    const metrics = new MemoryMetricRepo();
    const s = files();
    const r1 = await runXbrlFetch({ repo, metrics, bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: true, nIn: 2, nOut: 2, failed: 0, skipped: 0 });
    expect(s.requests).toEqual(['api.bseindia.com', 'www.bseindia.com', 'api.bseindia.com', 'www.bseindia.com']);
    expect(r1.requests).toEqual({ 'api.bseindia.com': 2, 'www.bseindia.com': 2 });
    const hdfc = metrics.rows.filter((m) => m.stockId === 1);
    const cipla = metrics.rows.filter((m) => m.stockId === 2);
    expect(hdfc.find((m) => m.metricName === 'pat_owners')?.value).toBeCloseTo(176_566_100_000, -6);
    expect(hdfc.every((m) => m.sourceDocId === 1 && m.periodEnd.toISOString().startsWith('2024-12-31'))).toBe(true);
    expect(cipla.length).toBeGreaterThan(3);
    expect(cipla.every((m) => m.sourceDocId === 2 && ['xbrl', 'computed'].includes(m.method))).toBe(true);
    expect(cipla.some((m) => m.method === 'xbrl')).toBe(true);
    expect(r1.rows).toBe(metrics.rows.length);
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['ingested', 'ingested']);

    const before = metrics.rows.length;
    const r2 = await runXbrlFetch({ repo, metrics, bse: s.bse, log: () => {} });
    expect(r2).toMatchObject({ ok: true, nIn: 0, nOut: 0, rows: 0 });
    expect(s.requests).toHaveLength(4); // 0 new requests
    expect(metrics.rows).toHaveLength(before);
  });

  it('one filing with several RESULTS docs (same stock, same quarter) is fetched once; a quarter already in metric is not fetched', async () => {
    const repo = repoWith([docs[0]!, { ...docs[0]!, filedAt: '2025-01-18T15:20:00+05:30' }]);
    const metrics = new MemoryMetricRepo();
    const s = files();
    const r1 = await runXbrlFetch({ repo, metrics, bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: true, nIn: 2, nOut: 2, failed: 0 });
    expect(s.requests).toEqual(['api.bseindia.com', 'www.bseindia.com']);
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['ingested', 'ingested']);

    // a later doc of the same stock and quarter (another run): the period is already in metric → 0 requests
    repo.add({ stockId: 1, nseSymbol: 'HDFCBANK', bseCode: '500180', sector: null, url: 'https://x/late.pdf', filedAt: new Date('2025-01-19T10:00:00+05:30') });
    const n = s.requests.length;
    const r2 = await runXbrlFetch({ repo, metrics, bse: s.bse, log: () => {} });
    expect(r2).toMatchObject({ ok: true, nIn: 1, nOut: 1, rows: 0 });
    expect(s.requests.length).toBe(n);
  });

  it('first: N handles only the first N filings; the rest stay pending, untouched', async () => {
    const repo = repoWith(docs);
    const s = files();
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, first: 1, log: () => {} });
    expect(r).toMatchObject({ nIn: 1, nOut: 1 });
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['ingested', null]);
  });

  it('a failed fetch is retryable and named in the run error (footer source); a skipped format is not retried', async () => {
    const repo = repoWith(docs);
    const metrics = new MemoryMetricRepo();
    const s = files();
    const download = s.bse.downloadXbrl;
    s.bse.downloadXbrl = async (q) => {
      if (!q.url.endsWith('hdfc.xml')) return download(q);
      s.requests.push('www.bseindia.com');
      throw new Error('HTTP 503 for https://www.bseindia.com/XBRLFILES/hdfc.xml');
    };
    const r1 = await runXbrlFetch({ repo, metrics, bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: false, nIn: 2, nOut: 1, failed: 1 });
    expect(r1.error).toContain('HDFCBANK');
    expect(r1.error).toContain('HTTP 503');
    expect(repo.rows[0]).toMatchObject({ xbrlStatus: 'failed' });
    expect(repo.rows[0]!.xbrlError).toContain('HTTP 503');

    // retry: the failed one is fetched again, the ingested one is not
    const ok = files();
    const r2 = await runXbrlFetch({ repo, metrics, bse: ok.bse, log: () => {} });
    expect(r2).toMatchObject({ ok: true, nIn: 1, nOut: 1, failed: 0 });
    expect(ok.requests).toEqual(['api.bseindia.com', 'www.bseindia.com']);
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['ingested', 'ingested']);
  });

  it('no XBRL listed yet for the quarter = failed (retryable), named with the period', async () => {
    const repo = repoWith([{ symbol: 'NEWCO', bse: '999999', filedAt: '2026-10-24T18:00:00+05:30' }]);
    const s = sources();
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, log: () => {} });
    expect(r).toMatchObject({ ok: false, failed: 1 });
    expect(repo.rows[0]!.xbrlError).toMatch(/no results XBRL listed for 2026-09-30/);
    expect(s.requests).toEqual(['api.bseindia.com']);
  });

  it('an unsupported format is stored as skipped with its reason and not fetched again', async () => {
    const repo = repoWith([{ symbol: 'CIPLA', bse: '500087', filedAt: '2024-10-29T16:00:00+05:30' }]);
    const s = sources({ bseLists: { '500087': [{ periodEnd: '2024-09-30', url: 'u' }] }, bseFiles: { u: '<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance"></xbrli:xbrl>' } });
    const r1 = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: true, nOut: 0, skipped: 1 });
    expect(repo.rows[0]!.xbrlStatus).toBe('skipped');
    const r2 = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, log: () => {} });
    expect(r2.nIn).toBe(0);
  });

  it('stays within the per-host caps: at most maxBseLists api.bseindia.com requests per run (D35), the rest wait', async () => {
    const many = Array.from({ length: 4 }, (_, i) => ({ symbol: `S${i}`, bse: `50000${i}`, filedAt: '2024-10-29T16:00:00+05:30' }));
    const repo = repoWith(many);
    const s = sources();
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, maxBseLists: 2, log: () => {} });
    expect(r.requests['api.bseindia.com']).toBe(2);
    expect(r.failed).toBe(4);
    expect(repo.rows.slice(2).every((d) => /request cap/.test(d.xbrlError ?? ''))).toBe(true);
  });

  describe('lender whose consolidated file lacks the NPA ratios (D51, D58)', () => {
    // IDFCFIRSTB Q2 FY27 from the saved BSE list: consolidated (GNPA/NNPA filed as 0) and standalone .html
    const list = parseXbrlList(JSON.parse(load('../bse/xbrl-list-539437-20261025.json')) as unknown).filter((q) => q.periodEnd === '2026-09-30');
    const consolidated = ixbrlToInstance(load('bfsi/idfcfirstb-2026-09-30-bse-ifbanking.html'));
    // the real standalone file, fetched live 25 Oct 17:02 IST (D58): GNPA 1.32 %, NNPA 0.40 %
    const standalone = ixbrlToInstance(load('bfsi/idfcfirstb-2026-09-30-bse-ifbanking-standalone.html'));
    const idfc = () =>
      sources({
        bseLists: { '539437': list },
        bseFiles: { [list[0]!.url]: consolidated, [list[0]!.standalone!.url]: standalone },
      });

    it('also fetches the standalone file (1 extra www request) and stores gnpa_pct / nnpa_pct from it', async () => {
      const repo = repoWith([{ symbol: 'IDFCFIRSTB', bse: '539437', filedAt: '2026-10-24T18:38:12+05:30' }]);
      const metrics = new MemoryMetricRepo();
      const s = idfc();
      const r = await runXbrlFetch({ repo, metrics, bse: s.bse, log: () => {} });
      expect(r).toMatchObject({ ok: true, nOut: 1, failed: 0 });
      expect(r.requests).toEqual({ 'api.bseindia.com': 1, 'www.bseindia.com': 2 });
      const v = (n: string) => metrics.rows.find((m) => m.metricName === n)?.value;
      expect([v('pat_owners'), v('gnpa_pct'), v('nnpa_pct')]).toEqual([10_491_700_000, 0.0132, 0.004]);
    });

    it('a lender whose consolidated file carries the ratios, or a non-lender, needs no standalone request', async () => {
      const repo = repoWith([
        { symbol: 'ICICIBANK', bse: '532174', filedAt: '2025-01-25T15:00:00+05:30' },
        { symbol: 'CIPLA', bse: '500087', filedAt: '2024-10-29T16:00:00+05:30' },
      ]);
      const s = sources({
        bseLists: {
          '532174': [{ periodEnd: '2024-12-31', url: 'icici.xml', standalone: { url: 'icici-sa.xml', ixbrlUrl: null } }],
          '500087': [{ periodEnd: '2024-09-30', url: 'cipla.xml', standalone: { url: 'cipla-sa.xml', ixbrlUrl: null } }],
        },
        bseFiles: { 'icici.xml': ICICI, 'cipla.xml': CIPLA },
      });
      const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, log: () => {} });
      expect(r).toMatchObject({ ok: true, nOut: 2 });
      expect(r.requests).toEqual({ 'api.bseindia.com': 2, 'www.bseindia.com': 2 });
    });

    describe('NBFC: standalone only when the consolidated file lists GNPA/NNPA as 0 (session-9 Q2)', () => {
      const BAJFIN = load('bfsi/bajfinance-2024-12-31-consolidated.xml');
      // the same real file with a Stage 3 ratio filed as 0, as HDFCBANK does for its RBI ratios
      const zero = BAJFIN.replace('</xbrli:xbrl>', '<in-bse-fin:GrossStageThreeAssetsPercentage contextRef="OneD" unitRef="pure" decimals="4">0</in-bse-fin:GrossStageThreeAssetsPercentage></xbrli:xbrl>');
      const nbfc = (file: string) => {
        const repo = repoWith([{ symbol: 'BAJFINANCE', bse: '500034', filedAt: '2025-01-29T16:00:00+05:30' }]);
        const s = sources({
          bseLists: { '500034': [{ periodEnd: '2024-12-31', url: 'bajfin.xml', standalone: { url: 'bajfin-sa.xml', ixbrlUrl: null } }] },
          bseFiles: { 'bajfin.xml': file, 'bajfin-sa.xml': load('bfsi/bajajhfl-2024-12-31-standalone.xml') },
        });
        return runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, log: () => {} });
      };

      it('no NPA concept in the consolidated file (the usual NBFC case, D52): no standalone request', async () => {
        const r = await nbfc(BAJFIN);
        expect(r).toMatchObject({ ok: true, nOut: 1, failed: 0 });
        expect(r.requests).toEqual({ 'api.bseindia.com': 1, 'www.bseindia.com': 1 });
      });

      it('a ratio concept filed as 0 on the consolidated file: 1 extra www request for the standalone file', async () => {
        const r = await nbfc(zero);
        expect(r).toMatchObject({ ok: true, nOut: 1, failed: 0 });
        expect(r.requests).toEqual({ 'api.bseindia.com': 1, 'www.bseindia.com': 2 });
      });
    });

    it('a failed standalone download fails the filing (retryable): nothing is written, so the next run fetches both again', async () => {
      const repo = repoWith([{ symbol: 'IDFCFIRSTB', bse: '539437', filedAt: '2026-10-24T18:38:12+05:30' }]);
      const metrics = new MemoryMetricRepo();
      const s = sources({ bseLists: { '539437': list }, bseFiles: { [list[0]!.url]: consolidated } });
      const r = await runXbrlFetch({ repo, metrics, bse: s.bse, log: () => {} });
      expect(r).toMatchObject({ ok: false, failed: 1 });
      expect(repo.rows[0]!.xbrlError).toContain('HTTP 404');
      expect(metrics.rows).toHaveLength(0);
    });
  });

  it('a block stops the run at once: the doc is failed (retryable) and the block is thrown after the job is logged', async () => {
    const repo = repoWith(docs);
    const s = files();
    s.bse.listResultsXbrl = async () => {
      throw new SourceBlockedError(403, 'https://api.bseindia.com/x', 'blocked');
    };
    await expect(runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, log: () => {} })).rejects.toBeInstanceOf(SourceBlockedError);
    expect(s.requests).toEqual([]);
    expect(repo.jobRuns.at(-1)).toMatchObject({ ok: false });
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['failed', null]); // the second filing is not tried
  });
});

describe('xbrl fetch for one quarter of named stocks (B-27, ce run xbrl-fetch --stocks --quarter)', () => {
  const stocks = [
    { stockId: 1, nseSymbol: 'HDFCBANK', bseCode: '500180', sector: null },
    { stockId: 2, nseSymbol: 'CIPLA', bseCode: '500087', sector: null },
  ];
  const lists = {
    '500180': [{ periodEnd: '2024-12-31', url: 'https://www.bseindia.com/XBRLFILES/hdfc.xml', standalone: { url: 'https://www.bseindia.com/XBRLFILES/hdfc-sa.xml', ixbrlUrl: null } }],
    '500087': [{ periodEnd: '2024-12-31', url: 'https://www.bseindia.com/XBRLFILES/cipla.xml' }],
  };

  it('never sends more than maxRequests BSE requests in all; a standalone file is skipped at the cap; a stored quarter costs 0', async () => {
    const metrics = new MemoryMetricRepo();
    const s = sources({ bseLists: lists, bseFiles: { 'https://www.bseindia.com/XBRLFILES/hdfc.xml': HDFC, 'https://www.bseindia.com/XBRLFILES/cipla.xml': CIPLA } });
    const repo = new MemoryXbrlFetchRepo();
    const r = await fetchQuarterXbrl({ repo, metrics, bse: s.bse, stocks, periodEnd: '2024-12-31', maxRequests: 2, log: () => {} });
    expect(s.requests).toEqual(['api.bseindia.com', 'www.bseindia.com']); // HDFC list + consolidated; its standalone and CIPLA wait
    expect(r.outcomes).toEqual([
      { name: 'HDFCBANK', status: 'ingested', rows: expect.any(Number), note: 'standalone file not fetched: BSE request cap 2 reached' },
      { name: 'CIPLA', status: 'failed', rows: 0, note: 'BSE request cap 2 reached' },
    ]);
    expect(r.requests).toEqual({ 'api.bseindia.com': 1, 'www.bseindia.com': 1 });
    expect(metrics.rows.every((m) => m.stockId === 1 && m.sourceDocId === null)).toBe(true);
    expect(repo.jobRuns).toEqual([expect.objectContaining({ stage: 'xbrl', ok: false, nIn: 2, nOut: 1 })]);

    const again = await fetchQuarterXbrl({ repo, metrics, bse: s.bse, stocks: stocks.slice(0, 1), periodEnd: '2024-12-31', maxRequests: 2, log: () => {} });
    expect(again.outcomes).toEqual([{ name: 'HDFCBANK', status: 'stored', rows: 0, note: null }]);
    expect(s.requests).toHaveLength(2);
  });

  it('a quarter not in the scrip list is failed with its period; a block is thrown after the job is logged', async () => {
    const s = sources({ bseLists: { '500180': [] } });
    const repo = new MemoryXbrlFetchRepo();
    const r = await fetchQuarterXbrl({ repo, metrics: new MemoryMetricRepo(), bse: s.bse, stocks: stocks.slice(0, 1), periodEnd: '2024-12-31', maxRequests: 6, log: () => {} });
    expect(r.outcomes).toEqual([{ name: 'HDFCBANK', status: 'failed', rows: 0, note: 'no results XBRL listed for 2024-12-31' }]);

    const blocked: XbrlBseSource = { listResultsXbrl: async () => Promise.reject(new SourceBlockedError(403, 'https://api.bseindia.com/x', 'blocked')), downloadXbrl: async () => '' };
    await expect(fetchQuarterXbrl({ repo, metrics: new MemoryMetricRepo(), bse: blocked, stocks, periodEnd: '2024-12-31', maxRequests: 6, log: () => {} })).rejects.toThrow(SourceBlockedError);
    expect(repo.jobRuns.at(-1)).toMatchObject({ ok: false, nOut: 0 });
  });
});

describe('xbrl fetch under the BSE budget (D92)', () => {
  it('filedSince: only new results filings are tried; a refused request stops the run and leaves the rest pending', async () => {
    const repo = repoWith([
      { symbol: 'OLD', bse: '500001', filedAt: '2026-07-20T15:00:00+05:30' }, // backfill era: not tried by the sweep
      { symbol: 'HDFCBANK', bse: '500180', filedAt: '2026-10-25T15:00:00+05:30' },
      { symbol: 'CIPLA', bse: '500087', filedAt: '2026-10-26T16:00:00+05:30' },
    ]);
    const requests: string[] = [];
    const bse: XbrlBseSource = {
      async listResultsXbrl() {
        requests.push('api.bseindia.com');
        throw new BseBudgetError('api.bseindia.com', 'cap', 'BSE daily cap reached: api.bseindia.com 12/12 on 2026-10-28 IST; not sent');
      },
      async downloadXbrl() {
        throw new Error('not reached');
      },
    };
    const logs: string[] = [];
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), bse, filedSince: new Date('2026-10-21T00:00:00+05:30'), log: (m) => logs.push(m) });
    expect(requests).toHaveLength(1); // the first refusal ends the run
    expect(r).toMatchObject({ ok: true, nIn: 2, nOut: 0, failed: 0 });
    expect(repo.rows.map((d) => [d.nseSymbol, d.xbrlStatus])).toEqual([['OLD', null], ['HDFCBANK', null], ['CIPLA', null]]);
    expect(logs).toEqual(['xbrl: stopped, BSE daily cap reached: api.bseindia.com 12/12 on 2026-10-28 IST; not sent; 2 filing(s) stay pending']);
  });
});
