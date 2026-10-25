import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import { SourceBlockedError } from '../src/sources/http.ts';
import { MemoryXbrlFetchRepo } from '../src/stages/memory-xbrl-fetch-repo.ts';
import { quarterEndBefore, runXbrlFetch, type XbrlBseSource, type XbrlNseSource } from '../src/stages/xbrl-fetch.ts';

const load = (p: string) => readFileSync(new URL(`./fixtures/xbrl/${p}`, import.meta.url), 'utf8');
const HDFC = load('bfsi/hdfcbank-2024-12-31-consolidated.xml');
const CIPLA = load('cipla-q2fy25-consolidated.xml');

/** Fakes that count every request they would send, by host. */
function sources(o: { nseRows?: { symbol: string; consolidated: boolean; periodEnd: string; xbrlUrl: string }[]; nseFiles?: Record<string, string>; bseLists?: Record<string, { periodEnd: string; url: string }[]>; bseFiles?: Record<string, string | Error> } = {}) {
  const requests: string[] = [];
  const nse: XbrlNseSource = {
    async financialResults() {
      requests.push('www.nseindia.com');
      return (o.nseRows ?? []).map((r) => ({ ...r, filedAt: null }));
    },
    async downloadXbrl(url) {
      requests.push('nsearchives.nseindia.com');
      const f = o.nseFiles?.[url];
      if (!f) throw new Error(`HTTP 404 for ${url}`);
      return f;
    },
  };
  const bse: XbrlBseSource = {
    async listResultsXbrl(code) {
      requests.push('api.bseindia.com');
      return (o.bseLists?.[code] ?? []).map((q) => ({ quarterCode: 'x', filedAt: new Date(), ixbrlUrl: null, ...q }));
    },
    async downloadXbrl(q) {
      requests.push('www.bseindia.com');
      const f = o.bseFiles?.[q.url];
      if (f === undefined) throw new Error(`HTTP 404 for ${q.url}`);
      if (f instanceof Error) throw f;
      return f;
    },
  };
  return { nse, bse, requests };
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
    { symbol: 'HDFCBANK', bse: '500180', filedAt: '2025-01-18T15:00:00+05:30' }, // on NSE's list (D35 primary)
    { symbol: 'CIPLA', bse: '500087', filedAt: '2024-10-29T16:00:00+05:30' }, // not on NSE's list → BSE
  ];
  const files = () =>
    sources({
      nseRows: [
        { symbol: 'HDFCBANK', consolidated: true, periodEnd: '2024-12-31', xbrlUrl: 'https://nsearchives.nseindia.com/hdfc-c.xml' },
        { symbol: 'TCS', consolidated: true, periodEnd: '2024-12-31', xbrlUrl: 'https://nsearchives.nseindia.com/tcs.xml' },
      ],
      nseFiles: { 'https://nsearchives.nseindia.com/hdfc-c.xml': HDFC },
      bseLists: { '500087': [{ periodEnd: '2024-09-30', url: 'https://www.bseindia.com/XBRLFILES/cipla.xml' }, { periodEnd: '2024-06-30', url: 'https://www.bseindia.com/XBRLFILES/old.xml' }] },
      bseFiles: { 'https://www.bseindia.com/XBRLFILES/cipla.xml': CIPLA },
    });

  it('fetches each new RESULTS filing XBRL once, NSE first then BSE, into xbrl metric rows; a re-run fetches 0 and inserts 0', async () => {
    const repo = repoWith(docs);
    const metrics = new MemoryMetricRepo();
    const s = files();
    const r1 = await runXbrlFetch({ repo, metrics, nse: s.nse, bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: true, nIn: 2, nOut: 2, failed: 0, skipped: 0 });
    expect(s.requests).toEqual(['www.nseindia.com', 'nsearchives.nseindia.com', 'api.bseindia.com', 'www.bseindia.com']);
    expect(r1.requests).toEqual({ 'www.nseindia.com': 1, 'nsearchives.nseindia.com': 1, 'api.bseindia.com': 1, 'www.bseindia.com': 1 });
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
    const r2 = await runXbrlFetch({ repo, metrics, nse: s.nse, bse: s.bse, log: () => {} });
    expect(r2).toMatchObject({ ok: true, nIn: 0, nOut: 0, rows: 0 });
    expect(s.requests).toHaveLength(4); // 0 new requests
    expect(metrics.rows).toHaveLength(before);
  });

  it('one filing with several RESULTS docs (same stock, same quarter) is fetched once; a quarter already in metric is not fetched', async () => {
    const repo = repoWith([docs[0]!, { ...docs[0]!, filedAt: '2025-01-18T15:20:00+05:30' }]);
    const metrics = new MemoryMetricRepo();
    const s = files();
    const r1 = await runXbrlFetch({ repo, metrics, nse: s.nse, bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: true, nIn: 2, nOut: 2, failed: 0 });
    expect(s.requests).toEqual(['www.nseindia.com', 'nsearchives.nseindia.com']);
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['ingested', 'ingested']);

    // a later doc of the same stock and quarter (another run): the period is already in metric → 0 requests
    repo.add({ stockId: 1, nseSymbol: 'HDFCBANK', bseCode: '500180', sector: null, url: 'https://x/late.pdf', filedAt: new Date('2025-01-19T10:00:00+05:30') });
    const n = s.requests.length;
    const r2 = await runXbrlFetch({ repo, metrics, nse: s.nse, bse: s.bse, log: () => {} });
    expect(r2).toMatchObject({ ok: true, nIn: 1, nOut: 1, rows: 0 });
    expect(s.requests.length).toBe(n);
  });

  it('first: N handles only the first N filings; the rest stay pending, untouched', async () => {
    const repo = repoWith(docs);
    const s = files();
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), nse: s.nse, bse: s.bse, first: 1, log: () => {} });
    expect(r).toMatchObject({ nIn: 1, nOut: 1 });
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['ingested', null]);
  });

  it('a failed fetch is retryable and named in the run error (footer source); a skipped format is not retried', async () => {
    const repo = repoWith(docs);
    const metrics = new MemoryMetricRepo();
    const s = files();
    s.nse.downloadXbrl = async () => {
      s.requests.push('nsearchives.nseindia.com');
      throw new Error('HTTP 503 for https://nsearchives.nseindia.com/hdfc-c.xml');
    };
    const r1 = await runXbrlFetch({ repo, metrics, nse: s.nse, bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: false, nIn: 2, nOut: 1, failed: 1 });
    expect(r1.error).toContain('HDFCBANK');
    expect(r1.error).toContain('HTTP 503');
    expect(repo.rows[0]).toMatchObject({ xbrlStatus: 'failed' });
    expect(repo.rows[0]!.xbrlError).toContain('HTTP 503');

    // retry: the failed one is fetched again, the ingested one is not
    const ok = files();
    const r2 = await runXbrlFetch({ repo, metrics, nse: ok.nse, bse: ok.bse, log: () => {} });
    expect(r2).toMatchObject({ ok: true, nIn: 1, nOut: 1, failed: 0 });
    expect(ok.requests).toEqual(['www.nseindia.com', 'nsearchives.nseindia.com']);
    expect(repo.rows.map((d) => d.xbrlStatus)).toEqual(['ingested', 'ingested']);
  });

  it('no XBRL listed yet for the quarter = failed (retryable), named with the period', async () => {
    const repo = repoWith([{ symbol: 'NEWCO', bse: '999999', filedAt: '2026-10-24T18:00:00+05:30' }]);
    const s = sources();
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), nse: s.nse, bse: s.bse, log: () => {} });
    expect(r).toMatchObject({ ok: false, failed: 1 });
    expect(repo.rows[0]!.xbrlError).toMatch(/no results XBRL listed for 2026-09-30/);
    expect(s.requests).toEqual(['www.nseindia.com', 'api.bseindia.com']);
  });

  it('an unsupported format is stored as skipped with its reason and not fetched again', async () => {
    const repo = repoWith([{ symbol: 'CIPLA', bse: '500087', filedAt: '2024-10-29T16:00:00+05:30' }]);
    const s = sources({ bseLists: { '500087': [{ periodEnd: '2024-09-30', url: 'u' }] }, bseFiles: { u: '<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance"></xbrli:xbrl>' } });
    const r1 = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), nse: s.nse, bse: s.bse, log: () => {} });
    expect(r1).toMatchObject({ ok: true, nOut: 0, skipped: 1 });
    expect(repo.rows[0]!.xbrlStatus).toBe('skipped');
    const r2 = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), nse: s.nse, bse: s.bse, log: () => {} });
    expect(r2.nIn).toBe(0);
  });

  it('stays within the per-host caps: at most maxBseLists api.bseindia.com requests per run (D35), the rest wait', async () => {
    const many = Array.from({ length: 4 }, (_, i) => ({ symbol: `S${i}`, bse: `50000${i}`, filedAt: '2024-10-29T16:00:00+05:30' }));
    const repo = repoWith(many);
    const s = sources();
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), nse: s.nse, bse: s.bse, maxBseLists: 2, log: () => {} });
    expect(r.requests['api.bseindia.com']).toBe(2);
    expect(r.failed).toBe(4);
    expect(repo.rows.slice(2).every((d) => /request cap/.test(d.xbrlError ?? ''))).toBe(true);
  });

  it('without an NSE source (NSE off) goes straight to BSE; NSE list failure falls back to BSE', async () => {
    const repo = repoWith([docs[1]!]);
    const s = files();
    const r = await runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), nse: null, bse: s.bse, log: () => {} });
    expect(r).toMatchObject({ ok: true, nOut: 1 });
    expect(s.requests).toEqual(['api.bseindia.com', 'www.bseindia.com']);

    const repo2 = repoWith([docs[1]!]);
    const s2 = files();
    s2.nse.financialResults = async () => {
      s2.requests.push('www.nseindia.com');
      throw new Error('HTTP 500');
    };
    const r2 = await runXbrlFetch({ repo: repo2, metrics: new MemoryMetricRepo(), nse: s2.nse, bse: s2.bse, log: () => {} });
    expect(r2).toMatchObject({ nOut: 1 });
    expect(r2.error).toContain('NSE results list: HTTP 500');
  });

  it('a block stops the run at once: the doc is failed (retryable) and the block is thrown after the job is logged', async () => {
    const repo = repoWith(docs);
    const s = files();
    s.nse.financialResults = async () => {
      throw new SourceBlockedError(403, 'https://www.nseindia.com/api/x', 'blocked');
    };
    await expect(runXbrlFetch({ repo, metrics: new MemoryMetricRepo(), nse: s.nse, bse: s.bse, log: () => {} })).rejects.toBeInstanceOf(SourceBlockedError);
    expect(s.requests).toEqual([]);
    expect(repo.jobRuns.at(-1)).toMatchObject({ ok: false });
    expect(repo.rows.every((d) => d.xbrlStatus === null)).toBe(true);
  });
});
