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
