// D115: the 07:30 IST price step. NSE's bhavcopy first (1 request per trading day), BSE's price file only as the fallback and
// only when BSE is not paused (D113). No request on a weekend or a listed holiday, none when the day is already stored.
import { HttpError } from '../sources/http.ts';
import type { JobLog } from '../stages/job-log.ts';
import { type BhavcopySource, ingestPrices } from './ingest.ts';
import { isTradingDay, parseNseBhavcopy, previousTradingDay, unzipSingle } from './nse-bhavcopy.ts';
import type { PriceRepo } from './repo.ts';

export interface NseBhavcopySource {
  /** The zipped bhavcopy of one trading day (YYYY-MM-DD). */
  fetchBhavcopy(day: string): Promise<Uint8Array>;
}

export interface DailyPricesResult {
  ok: boolean;
  /** Where the stored rows came from; null = nothing loaded (not a trading day, already stored, or the file is missing). */
  source: 'nse' | 'bse' | null;
  date: string; // the trade date asked for
  matched: number;
  inserted: number;
  missing: string[];
}

const short = (err: unknown) => (err instanceof HttpError ? `HTTP ${err.status}` : err instanceof Error ? err.message : String(err));

export async function runDailyPrices(o: {
  runDate: string; // IST YYYY-MM-DD of the slot
  /** A manual `ce run prices --date`: load this trade date (must be a trading day) instead of the one before runDate. */
  tradeDate?: string;
  holidays: readonly string[];
  stocks: { id: number; isin: string; nseSymbol: string; bseCode: string }[];
  repo: PriceRepo;
  nse: NseBhavcopySource;
  /** null = BSE not allowed in this job, or off. */
  bse: BhavcopySource | null;
  /** The D113 pause line when BSE is paused today, else null. */
  bsePaused: string | null;
  jobLog: JobLog;
  log: (m: string) => void;
}): Promise<DailyPricesResult> {
  const jobId = await o.jobLog.startJob('prices');
  const done = async (r: DailyPricesResult, error: string | null = null) => {
    await o.jobLog.finishJob(jobId, { ok: r.ok, nIn: o.stocks.length, nOut: r.inserted, error });
    return r;
  };
  const none = { source: null, matched: 0, inserted: 0, missing: [] };
  const asked = o.tradeDate ?? o.runDate;
  if (!isTradingDay(asked, o.holidays)) {
    o.log(`prices: ${asked} IST is not a trading day; no price file requested`);
    return done({ ok: true, date: asked, ...none });
  }
  const target = o.tradeDate ?? previousTradingDay(o.runDate, o.holidays);
  const day = new Date(`${target}T00:00:00Z`);
  if ((await o.repo.countOn(day)) > 0) {
    o.log(`prices: ${target} already stored; no price file requested`);
    return done({ ok: true, date: target, ...none });
  }

  let nseErr: unknown;
  try {
    const { date, rows } = parseNseBhavcopy(unzipSingle(await o.nse.fetchBhavcopy(target)));
    if (date !== target) throw new Error(`NSE bhavcopy: TradDt ${date}, asked for ${target}`);
    const bySymbol = new Map([...rows.values()].map((r) => [r.symbol, r]));
    const missing: string[] = [];
    const found = o.stocks.flatMap((s) => {
      const p = rows.get(s.isin) ?? bySymbol.get(s.nseSymbol);
      if (!p) missing.push(s.nseSymbol || s.isin);
      return p ? [{ stockId: s.id, date: day, close: p.close, prevClose: p.prevClose, volume: p.volume, source: 'nse' as const }] : [];
    });
    const inserted = await o.repo.insertPrices(found);
    o.log(`prices: NSE bhavcopy ${target} matched=${found.length} inserted=${inserted} missing=${missing.join(',') || 'none'}`);
    return done({ ok: true, source: 'nse', date: target, matched: found.length, inserted, missing });
  } catch (err) {
    nseErr = err;
  }

  const why = `NSE ${target} (${short(nseErr)})`;
  if (o.bsePaused || !o.bse) {
    const error = `price file missing: ${why}; ${o.bsePaused ? `BSE paused (${o.bsePaused})` : 'BSE not used (off or not in this job)'}`;
    o.log(`prices: ${error}`);
    return done({ ok: false, date: target, ...none }, error);
  }
  o.log(`prices: NSE bhavcopy ${target} not loaded (${short(nseErr)}); trying the BSE price file`);
  try {
    const r = await ingestPrices({ source: o.bse, stocks: o.stocks, repo: o.repo, asOf: new Date(`${o.runDate}T12:00:00+05:30`) });
    o.log(`prices: BSE bhavcopy ${r.date} matched=${r.matched} inserted=${r.inserted} missing=${r.missing.join(',') || 'none'}`);
    return done({ ok: true, source: 'bse', date: r.date, matched: r.matched, inserted: r.inserted, missing: r.missing });
  } catch (err) {
    const error = `price file missing: ${why}; BSE failed (${short(err)})`;
    o.log(`prices: ${error}`);
    return done({ ok: false, date: target, ...none }, error);
  }
}
