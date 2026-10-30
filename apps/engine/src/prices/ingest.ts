import { parseBhavcopyPrices } from './bhavcopy.ts';
import type { PriceRepo } from './repo.ts';

export interface BhavcopySource {
  /** Bhavcopy CSV of the latest trading day on or before `asOf`. */
  fetchBhavcopy(asOf: Date): Promise<{ day: string; text: string }>;
}

export interface PriceIngestResult {
  date: string;
  matched: number;
  inserted: number;
  /** Watchlist BSE codes with no CM/STK row that day (suspended, delisted, wrong code). */
  missing: string[];
}

/** B-08: one bhavcopy → price_daily rows for the watchlist. Idempotent: re-running a day inserts 0. */
export async function ingestPrices(opts: {
  source: BhavcopySource;
  stocks: { id: number; bseCode: string }[];
  repo: PriceRepo;
  asOf: Date;
}): Promise<PriceIngestResult> {
  const { text } = await opts.source.fetchBhavcopy(opts.asOf);
  const { date, rows } = parseBhavcopyPrices(text);
  const day = new Date(`${date}T00:00:00Z`);
  const missing: string[] = [];
  const found = opts.stocks.flatMap((s) => {
    const p = rows.get(s.bseCode);
    if (!p) missing.push(s.bseCode);
    return p ? [{ stockId: s.id, date: day, ...p, prevClose: null, source: 'bse' as const }] : [];
  });
  const inserted = await opts.repo.insertPrices(found);
  return { date, matched: found.length, inserted, missing };
}
