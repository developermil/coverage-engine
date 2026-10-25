import { istDate } from './llm/spend.ts';

const DAY = 86_400_000;

/**
 * `ce backfill --quarters N` (B-16): discover from today (IST) − (N × 92 + 30) days, so the results filings of the
 * oldest of the last N quarters (due within 45 days of its end, 60 for Q4) are inside the window.
 */
export function backfillSince(now: Date, quarters: number): Date {
  const today = new Date(`${istDate(now)}T00:00:00+05:30`);
  return new Date(today.getTime() - (quarters * 92 + 30) * DAY);
}

/**
 * Runs the stages in order; each returns ok. Stops at the first stage that is not ok. Analyse uses the backfill cap (D39). Wired into
 * `ce backfill` (cli.ts) since B-16c; the stages are stages/{discover,fetch,extract,analyse,signals}.ts + the digest.
 */
export async function runBackfill(o: {
  quarters: number;
  now: Date;
  discover: (since: Date) => Promise<boolean>;
  fetch: () => Promise<boolean>;
  extract: () => Promise<boolean>;
  analyse: () => Promise<boolean>;
  signals: () => Promise<boolean>;
  digest: () => Promise<boolean>;
  log?: (msg: string) => void;
}): Promise<boolean> {
  const { log = console.error } = o;
  const since = backfillSince(o.now, o.quarters);
  log(`backfill: ${o.quarters} quarter(s), discover since ${istDate(since)} (IST)`);
  for (const [name, run] of [['discover', () => o.discover(since)], ['fetch', o.fetch], ['extract', o.extract], ['analyse', o.analyse], ['signals', o.signals], ['digest', o.digest]] as const) {
    if (!(await run())) {
      log(`backfill: stopped, ${name} failed`);
      return false;
    }
  }
  return true;
}
