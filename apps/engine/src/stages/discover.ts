import type { MarketListing } from '../sources/bse.ts';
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

/** A source that lists every scrip's filings for a window in one paged listing (D31). */
export interface MarketSource {
  listMarketFilings(stocks: Stock[], since: Date): Promise<MarketListing>;
}

export interface MarketDiscoverReport extends DiscoverReport {
  pages: number;
  rowsSeen: number;
}

/**
 * D31 Discover: one market-wide listing filtered to the watchlist, instead of one listing per stock. A failed listing fails
 * the job; it does not fan out into per-stock calls (that load is what got us blocked). Classification is the source's.
 */
export async function runMarketDiscover(opts: { source: MarketSource; stocks: Stock[]; repo: DiscoverRepo; since: Date }): Promise<MarketDiscoverReport> {
  const { source, stocks, repo, since } = opts;
  const jobRunId = await repo.startJob('discover');
  let result: JobRunResult;
  let reclassified = 0;
  let pages = 0;
  let rowsSeen = 0;
  try {
    const listing = await source.listMarketFilings(stocks, since);
    ({ pages, rowsSeen } = listing);
    const r = await repo.upsertDiscovered(listing.refs);
    reclassified = r.reclassified;
    result = { ok: true, nIn: listing.refs.length, nOut: r.inserted, error: null };
  } catch (err) {
    result = { ok: false, nIn: 0, nOut: 0, error: `market-wide: ${err instanceof Error ? err.message : String(err)}` };
  }
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, reclassified, pages, rowsSeen };
}
