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
 * Runs the stages in order; each returns ok. Analyse uses the backfill cap (D39). Wired into `ce backfill` (cli.ts) since
 * B-16c. D44: a stage that returns false had per-document failures (failed docs are listed in the digest footer, R12), so
 * the backfill goes on; only a thrown stage-level error stops it (a source block raised by trapBlocks, or a billing/auth/
 * budget STOP) and is rethrown. Returns false only when the digest fails its width check.
 */
export async function runBackfill(o: {
  quarters: number;
  now: Date;
  discover: (since: Date) => Promise<boolean>;
  fetch: () => Promise<boolean>;
  extract: () => Promise<boolean>;
  links: () => Promise<boolean>; // B-11b: after extract, so a fetched transcript is extracted before analyse
  analyse: () => Promise<boolean>;
  signals: () => Promise<boolean>;
  digest: () => Promise<boolean>;
  log?: (msg: string) => void;
}): Promise<boolean> {
  const { log = console.error } = o;
  const since = backfillSince(o.now, o.quarters);
  log(`backfill: ${o.quarters} quarter(s), discover since ${istDate(since)} (IST)`);
  const withFailures: string[] = [];
  for (const [name, run] of [['discover', () => o.discover(since)], ['fetch', o.fetch], ['extract', o.extract], ['links', o.links], ['analyse', o.analyse], ['signals', o.signals]] as const) {
    try {
      if (!(await run())) withFailures.push(name);
    } catch (err) {
      log(`backfill: stopped at ${name}: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }
  const digestOk = await o.digest();
  log(withFailures.length ? `backfill: done; per-document failures in ${withFailures.join(', ')} (listed in the digest footer)` : 'backfill: done');
  return digestOk;
}
