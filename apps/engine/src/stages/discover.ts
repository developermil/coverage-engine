import { type DayPlan, istDay, istDayStart, type MarketListing, type RowMark } from '../sources/bse.ts';
import type { FilingRef, FilingSource, Stock } from '../sources/types.ts';
import type { JobLog, JobRunResult, StageReport } from './job-log.ts';

export interface DiscoverRepo extends JobLog {
  /**
   * Inserts new documents (status=discovered; (source, source_id) duplicates skipped) and updates doc_type on
   * existing rows that are still `discovered` when the classifier now says otherwise. Later statuses are never touched.
   */
  upsertDiscovered(refs: FilingRef[]): Promise<{ inserted: number; reclassified: number }>;
}

export interface DiscoverReport extends StageReport {
  reclassified: number;
}

/** §1 Discover: list each stock's filings since `since`, store new ones. Idempotent. */
export async function runDiscover(opts: { source: FilingSource; stocks: Stock[]; repo: DiscoverRepo; since: Date }): Promise<DiscoverReport> {
  const { source, stocks, repo, since } = opts;
  const jobRunId = await repo.startJob('discover');
  let nIn = 0;
  let nOut = 0;
  let reclassified = 0;
  const errors: string[] = [];
  for (const stock of stocks) {
    try {
      const refs = await source.listFilings(stock, since);
      nIn += refs.length;
      const r = await repo.upsertDiscovered(refs);
      nOut += r.inserted;
      reclassified += r.reclassified;
    } catch (err) {
      errors.push(`${stock.bseCode}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const result: JobRunResult = { ok: errors.length === 0, nIn, nOut, error: errors.length ? errors.join('; ') : null };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, reclassified };
}

/** A source that lists every scrip's filings one IST day at a time, newest first (D31). */
export interface MarketSource {
  readonly name: string;
  listMarketFilings(stocks: Stock[], plan: DayPlan[], opts: { maxPages: number; overlapMs: number }): Promise<MarketListing>;
}

/** D32: a day whose listing completed down to `newest` (null = the day had no rows then), as of `completedAt`. */
export interface DayMark {
  day: string; // YYYYMMDD, IST
  newest: RowMark | null;
  completedAt: Date; // when the run that completed it started
}

export interface MarkRepo {
  marks(source: string, fromDay: string): Promise<DayMark[]>;
  saveMarks(source: string, marks: DayMark[]): Promise<void>;
}

const DAY_MS = 86_400_000;
const MARK_LOOKBACK_DAYS = 30;

/** The last weekday before `now`'s IST day (BSE holidays are not known here; a holiday lists few rows). */
export function lastTradingDay(now: Date): string {
  let d = new Date(istDayStart(istDay(now)).getTime() - DAY_MS / 2);
  while ([0, 6].includes(new Date(d.getTime() + 330 * 60_000).getUTCDay())) d = new Date(d.getTime() - DAY_MS);
  return istDay(d);
}

/**
 * D32: the days to list, newest first, from today down to the floor (the oldest stored mark, else the last trading day; `since`
 * can lower it). A day is skipped when its mark was taken after the day ended (plus the overlap), because no row can be added
 * to it then; a day with an older mark is paged only down to that mark; a day without one is listed in full.
 */
export function planDays(opts: { now: Date; marks: DayMark[]; since?: string; overlapMs: number }): DayPlan[] {
  const byDay = new Map(opts.marks.map((m) => [m.day, m]));
  let floor = opts.marks.length ? opts.marks.map((m) => m.day).sort()[0]! : lastTradingDay(opts.now);
  if (opts.since && opts.since < floor) floor = opts.since;
  const plan: DayPlan[] = [];
  for (let day = istDay(opts.now); day >= floor; day = istDay(new Date(istDayStart(day).getTime() - DAY_MS / 2))) {
    const m = byDay.get(day);
    if (m && m.completedAt.getTime() >= istDayStart(day).getTime() + DAY_MS + opts.overlapMs) continue;
    plan.push({ day, stopAt: m?.newest ?? null });
  }
  return plan;
}

export interface MarketDiscoverReport extends DiscoverReport {
  pages: number;
  rowsSeen: number;
  plan: DayPlan[];
  days: MarketListing['days'];
  pending: string[];
  raw: NonNullable<MarketListing['raw']>; // every row the source fetched, all scrips (BSE only; `--save`)
}

/**
 * D31/D32 Discover: the market-wide listing filtered to the watchlist, instead of one listing per stock, paged only down to each
 * day's high-water mark. Refs are stored first; then the mark of every day whose listing completed is advanced. A day that ran
 * out of request budget keeps its old mark and is listed again by the next run. A failed listing fails the job; it does not
 * fan out into per-stock calls (that load is what got us blocked). The refs of the pages it read before failing are still
 * stored, and the days it completed still advance their marks. Classification is the source's.
 */
export async function runMarketDiscover(opts: {
  source: MarketSource;
  stocks: Stock[];
  repo: DiscoverRepo & MarkRepo;
  now: Date;
  since?: string;
  maxPages: number;
  overlapMs: number;
}): Promise<MarketDiscoverReport> {
  const { source, stocks, repo, now } = opts;
  const jobRunId = await repo.startJob('discover');
  let result: JobRunResult;
  let reclassified = 0;
  let plan: DayPlan[] = [];
  let listing: MarketListing = { refs: [], pages: 0, rowsSeen: 0, days: [], pending: [] };
  try {
    const marks = await repo.marks(source.name, istDay(new Date(now.getTime() - MARK_LOOKBACK_DAYS * DAY_MS)));
    plan = planDays({ now, marks, since: opts.since, overlapMs: opts.overlapMs });
    listing = await source.listMarketFilings(stocks, plan, { maxPages: opts.maxPages, overlapMs: opts.overlapMs });
    const r = await repo.upsertDiscovered(listing.refs);
    reclassified = r.reclassified;
    const old = new Map(marks.map((m) => [m.day, m.newest]));
    await repo.saveMarks(
      source.name,
      listing.days.filter((d) => d.complete).map((d) => {
        const prev = old.get(d.day) ?? null;
        return { day: d.day, newest: prev && (!d.newest || prev.at > d.newest.at) ? prev : d.newest, completedAt: now };
      }),
    );
    const days = listing.pending.join(',');
    if (listing.error) {
      const error = `market-wide: ${listing.error} (after ${listing.pages} pages; ${listing.refs.length} refs kept; pending days ${days})`;
      result = { ok: false, nIn: listing.refs.length, nOut: r.inserted, error };
    } else {
      const pending = listing.pending.length ? `request budget ${opts.maxPages} reached; pending days ${days}` : null;
      result = { ok: true, nIn: listing.refs.length, nOut: r.inserted, error: pending };
    }
  } catch (err) {
    result = { ok: false, nIn: 0, nOut: 0, error: `market-wide: ${err instanceof Error ? err.message : String(err)}` };
  }
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, reclassified, pages: listing.pages, rowsSeen: listing.rowsSeen, plan, days: listing.days, pending: listing.pending, raw: listing.raw ?? [] };
}

const UNION_TOLERANCE_MS = 15 * 60_000;

/**
 * D35 `--compare`: which per-stock BSE filings the NSE + BSE union holds. A filing counts when BSE's cross-check stored its
 * NEWSID, else when a stored NSE doc of the stock was filed within 15 min of it (nearest first, each NSE doc used once).
 */
export function unionCoverage<T extends { sourceId: string; filedAt: Date }>(perStock: T[], storedBse: Set<string>, storedNse: Date[]): { viaBse: number; viaNse: number; missed: T[] } {
  const free = [...storedNse];
  let viaBse = 0;
  let viaNse = 0;
  const missed: T[] = [];
  for (const f of perStock) {
    if (storedBse.has(f.sourceId)) {
      viaBse++;
      continue;
    }
    let best = -1;
    for (const [i, t] of free.entries()) {
      const dt = Math.abs(t.getTime() - f.filedAt.getTime());
      if (dt <= UNION_TOLERANCE_MS && (best < 0 || dt < Math.abs(free[best]!.getTime() - f.filedAt.getTime()))) best = i;
    }
    if (best < 0) missed.push(f);
    else {
      free.splice(best, 1);
      viaNse++;
    }
  }
  return { viaBse, viaNse, missed };
}
