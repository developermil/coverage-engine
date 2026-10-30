import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadSourcesConfig } from '../src/config/sources.ts';
import { MemoryPriceRepo } from '../src/prices/memory-repo.ts';
import { runDailyPrices } from '../src/prices/daily.ts';
import { isTradingDay, nseBhavcopyUrl, parseNseBhavcopy, previousTradingDay, unzipSingle } from '../src/prices/nse-bhavcopy.ts';
import { HttpError } from '../src/sources/http.ts';
import { nseClient } from '../src/sources/nse.ts';
import { MemoryJobLog } from '../src/stages/job-log.ts';

// Step 3b (S41, D115): the NSE equity bhavcopy (UDiFF CM, zip) is the primary daily price file; BSE's is the fallback.
const FIX = new URL('./fixtures/nse/', import.meta.url);
const ZIP = new Uint8Array(readFileSync(new URL('BhavCopy_NSE_CM_0_0_0_20261030_F_0000.csv.zip', FIX)));
const CSV = readFileSync(new URL('BhavCopy_NSE_CM_0_0_0_20261030_F_0000.csv', FIX), 'utf8');
const TOP50 = readFileSync(new URL('../../../config/watchlists/analyst-bfsi-01-top50.csv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map((l, i) => {
    const [bseCode = '', nseSymbol = '', isin = ''] = l.split(',');
    return { id: i + 1, bseCode, nseSymbol, isin };
  });
const BSE_CSV = 'TradDt,Sgmt,FinInstrmTp,FinInstrmId,ClsPric,TtlTradgVol\n2026-10-30,CM,STK,500180,1700.5,1234\n';

/** NSE / BSE sources that count their calls; `nse` answers with the zip, or throws `nseErr`. */
function sources(o: { nseErr?: Error; bse?: boolean } = {}) {
  const calls: string[] = [];
  const nse = {
    fetchBhavcopy: async (day: string) => {
      calls.push(`nse ${day}`);
      if (o.nseErr) throw o.nseErr;
      return ZIP;
    },
  };
  const bse = o.bse === false ? null : {
    fetchBhavcopy: async (asOf: Date) => {
      calls.push(`bse ${asOf.toISOString().slice(0, 10)}`);
      return { day: '20261030', text: BSE_CSV };
    },
  };
  return { calls, nse, bse };
}
const run = (s: ReturnType<typeof sources>, o: { runDate?: string; holidays?: string[]; bsePaused?: string | null; repo?: MemoryPriceRepo } = {}) => {
  const repo = o.repo ?? new MemoryPriceRepo();
  const jobLog = new MemoryJobLog();
  const logs: string[] = [];
  return runDailyPrices({ runDate: o.runDate ?? '2026-11-02', holidays: o.holidays ?? [], stocks: TOP50, repo, nse: s.nse, bse: s.bse, bsePaused: o.bsePaused ?? null, jobLog, log: (m) => logs.push(m) })
    .then((r) => ({ r, repo, jobLog, logs }));
};

describe('NSE bhavcopy: file, parse, trading days', () => {
  it('URL of a trading day (UDiFF CM zip on nsearchives)', () => {
    expect(nseBhavcopyUrl('2026-10-30')).toBe('https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_20261030_F_0000.csv.zip');
  });

  it('unzips the one CSV and parses CM / STK rows: close, prev close, volume; EQ wins over another series of the same ISIN', () => {
    expect(unzipSingle(ZIP)).toBe(CSV);
    const p = parseNseBhavcopy(CSV);
    expect(p.date).toBe('2026-10-30');
    expect(p.rows.size).toBe(50); // 49 watchlist + OTHERCO; the ETF row is not STK; HDFCBANK's BL row loses to EQ
    expect(p.rows.get('INE040A01034')).toEqual({ symbol: 'HDFCBANK', series: 'EQ', close: 100, prevClose: 99, volume: 10000 });
  });

  it('a bad row or a missing column is an error, not a silent 0', () => {
    expect(() => parseNseBhavcopy(CSV.replace('TtlTradgVol', 'Vol'))).toThrow(/missing column TtlTradgVol/);
    expect(() => parseNseBhavcopy(CSV.replace(',100.0,100.0,99.0,', ',x,x,99.0,'))).toThrow(/bad price row/);
  });

  it('trading days: weekends and listed holidays are not; the target is the trading day before the run date', () => {
    expect(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02'].map((d) => isTradingDay(d, []))).toEqual([true, false, false, true]);
    expect(previousTradingDay('2026-11-02', [])).toBe('2026-10-30'); // Monday → Friday
    expect(previousTradingDay('2026-11-03', [])).toBe('2026-11-02');
    expect(previousTradingDay('2026-11-11', ['2026-11-10'])).toBe('2026-11-09'); // the day after a holiday
  });
});

describe('daily prices: NSE first, BSE fallback (D115)', () => {
  it('Mon 2 Nov: 1 NSE request for Fri 30 Oct; all 50 top-50 stocks mapped but YESBANK (not in the file); rows say source nse', async () => {
    const s = sources();
    const { r, repo, jobLog, logs } = await run(s);
    expect(s.calls).toEqual(['nse 2026-10-30']);
    expect(r).toMatchObject({ ok: true, source: 'nse', date: '2026-10-30', matched: 49, inserted: 49, missing: ['YESBANK'] });
    const hdfc = repo.rows.find((x) => x.stockId === 1)!;
    expect(hdfc).toMatchObject({ close: 100, prevClose: 99, volume: 10000, source: 'nse' });
    expect(jobLog.jobRuns).toEqual([{ id: 1, stage: 'prices', ok: true, nIn: 50, nOut: 49, error: null }]);
    expect(logs).toEqual(['prices: NSE bhavcopy 2026-10-30 matched=49 inserted=49 missing=YESBANK']);
  });

  it('a stock whose ISIN is not in the file is matched by NSE symbol', async () => {
    const s = sources();
    const repo = new MemoryPriceRepo();
    const stocks = TOP50.map((x) => (x.nseSymbol === 'ICICIBANK' ? { ...x, isin: 'INE000000000' } : x));
    const r = await runDailyPrices({ runDate: '2026-11-02', holidays: [], stocks, repo, nse: s.nse, bse: s.bse, bsePaused: null, jobLog: new MemoryJobLog(), log: () => {} });
    expect(r.missing).toEqual(['YESBANK']);
  });

  it('weekend or holiday run date: no request to either exchange', async () => {
    for (const [runDate, holidays] of [['2026-10-31', []], ['2026-11-01', []], ['2026-11-10', ['2026-11-10']]] as const) {
      const s = sources();
      const { r, logs } = await run(s, { runDate, holidays: [...holidays] });
      expect(s.calls).toEqual([]);
      expect(r).toMatchObject({ ok: true, source: null, inserted: 0 });
      expect(logs).toEqual([`prices: ${runDate} IST is not a trading day; no price file requested`]);
    }
  });

  it('the target day already stored: no request (one file per trading day)', async () => {
    const repo = new MemoryPriceRepo();
    await run(sources(), { repo });
    const s = sources();
    const { r } = await run(s, { repo });
    expect(s.calls).toEqual([]);
    expect(r).toMatchObject({ ok: true, inserted: 0 });
  });

  it('NSE file missing (404, e.g. an unlisted holiday): BSE fallback when BSE is not paused; rows say source bse', async () => {
    const s = sources({ nseErr: new HttpError(404, nseBhavcopyUrl('2026-10-30'), 'HTTP 404') });
    const { r, repo, logs } = await run(s);
    expect(s.calls).toEqual(['nse 2026-10-30', 'bse 2026-11-02']);
    expect(r).toMatchObject({ ok: true, source: 'bse', date: '2026-10-30', matched: 1 });
    expect(repo.rows[0]).toMatchObject({ stockId: 1, close: 1700.5, prevClose: null, source: 'bse' });
    expect(logs[0]).toBe('prices: NSE bhavcopy 2026-10-30 not loaded (HTTP 404); trying the BSE price file');
  });

  it('NSE fails and BSE is paused (or not allowed): no BSE request; "price file missing" in the job_run (source health)', async () => {
    for (const o of [{ bsePaused: 'BSE paused until 2026-11-03 00:00 IST: 403 at 05:30:24 IST (sweep 05:30)' }, { bse: false }]) {
      const s = sources({ nseErr: new HttpError(503, nseBhavcopyUrl('2026-10-30'), 'HTTP 503'), ...('bse' in o ? { bse: false } : {}) });
      const { r, jobLog } = await run(s, { bsePaused: 'bsePaused' in o ? o.bsePaused : null });
      expect(s.calls).toEqual(['nse 2026-10-30']);
      expect(r).toMatchObject({ ok: false, source: null, inserted: 0 });
      expect(jobLog.jobRuns[0]!.error).toMatch(/^price file missing: NSE 2026-10-30 \(HTTP 503\); BSE (paused|not used)/);
    }
  });

  it('the NSE client for the price file: one retry with backoff on a 503, then it gives up (no loop); a 404 is not retried', async () => {
    let n = 0;
    const sleeps: number[] = [];
    const fetch = (async () => (n++, new Response('busy', { status: 503 }))) as unknown as typeof globalThis.fetch;
    const http = nseClient(loadSourcesConfig().nse, { fetch, retries: 1, sleep: async (ms) => void sleeps.push(ms), log: () => {} });
    await expect(http.get(nseBhavcopyUrl('2026-10-30'))).rejects.toThrow(/HTTP 503/);
    expect(n).toBe(2);
    expect(sleeps).toContain(2000); // the backoff (the others are the 0.2 req/s spacing)
    let m = 0;
    const notFound = (async () => (m++, new Response('', { status: 404 }))) as unknown as typeof globalThis.fetch;
    await expect(nseClient(loadSourcesConfig().nse, { fetch: notFound, retries: 1, sleep: async () => {}, log: () => {} }).get(nseBhavcopyUrl('2026-10-30'))).rejects.toThrow(/HTTP 404/);
    expect(m).toBe(1);
  });
});
