import type { FilingSource, Stock } from '../sources/types.ts';

const WINDOW_DAYS = 120;
const IST_MS = 330 * 60_000;

export interface G0Result {
  at: Date;
  hits: number;
  total: number;
  misses: string[];
}

/** 05-plan G0: share of seed stocks for which the source lists ≥ 1 RESULTS filing in the last 120 days. */
export async function runG0(source: FilingSource, stocks: Stock[], now: Date = new Date()): Promise<G0Result> {
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
  let hits = 0;
  const misses: string[] = [];
  for (const s of stocks) {
    try {
      const refs = await source.listFilings(s, since);
      if (refs.some((r) => r.docType === 'RESULTS')) hits++;
      else misses.push(`${s.nseSymbol} (${s.bseCode}): 0 RESULTS of ${refs.length} filings`);
    } catch (err) {
      misses.push(`${s.nseSymbol} (${s.bseCode}): error ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { at: now, hits, total: stocks.length, misses };
}

/** One Markdown table row for handoffs/G0-runs.md. */
export function g0LogRow(run: number, r: G0Result): string {
  const ist = new Date(r.at.getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' ');
  const pct = ((r.hits / r.total) * 100).toFixed(1);
  return `| ${run} | ${ist} IST | ${r.hits}/${r.total} | ${pct} % | ${r.misses.join('; ') || '—'} |`;
}
