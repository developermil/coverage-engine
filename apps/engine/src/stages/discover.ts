import type { FilingRef, FilingSource, Stock } from '../sources/types.ts';

export interface JobRunResult {
  ok: boolean;
  nIn: number;
  nOut: number;
  error: string | null;
}

export interface DiscoverRepo {
  /** Inserts documents (status=discovered); (source, source_id) duplicates are skipped. Returns rows inserted. */
  insertDiscovered(refs: FilingRef[]): Promise<number>;
  startJob(stage: string): Promise<number>;
  finishJob(id: number, result: JobRunResult): Promise<void>;
}

export interface StageReport extends JobRunResult {
  jobRunId: number;
}

/** §1 Discover: list each stock's filings since `since`, store new ones. Idempotent. */
export async function runDiscover(opts: { source: FilingSource; stocks: Stock[]; repo: DiscoverRepo; since: Date }): Promise<StageReport> {
  const { source, stocks, repo, since } = opts;
  const jobRunId = await repo.startJob('discover');
  let nIn = 0;
  let nOut = 0;
  const errors: string[] = [];
  for (const stock of stocks) {
    try {
      const refs = await source.listFilings(stock, since);
      nIn += refs.length;
      nOut += await repo.insertDiscovered(refs);
    } catch (err) {
      errors.push(`${stock.bseCode}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const result: JobRunResult = { ok: errors.length === 0, nIn, nOut, error: errors.length ? errors.join('; ') : null };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result };
}
