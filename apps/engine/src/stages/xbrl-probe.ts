import type { XbrlQuarter } from '../sources/bse.ts';
import { SourceBlockedError, SourceCoolingError } from '../sources/http.ts';
import type { ListCache } from './history-backfill.ts';

export interface ProbeOutcome {
  name: string;
  status: 'saved' | 'not_listed' | 'failed';
  periodEnd: string | null;
  file: string | null;
  note: string | null;
}

/**
 * `ce xbrl probe`: for each stock, its BSE XBRL list (or the list cached today by the backfill) and the raw file of its
 * latest listed quarter, saved as a parser fixture. No parsing, no DB write. A block stops the remaining stocks.
 */
export async function probeXbrl(o: {
  stocks: { name: string; bseCode: string }[];
  list: (bseCode: string) => Promise<XbrlQuarter[]>;
  get: (url: string) => Promise<string>;
  lists: ListCache;
  save: (file: string, text: string) => void;
}): Promise<ProbeOutcome[]> {
  const out: ProbeOutcome[] = [];
  let stopped: string | null = null;
  for (const s of o.stocks) {
    if (stopped) {
      out.push({ name: s.name, status: 'failed', periodEnd: null, file: null, note: `not sent: ${stopped}` });
      continue;
    }
    try {
      const cached = o.lists.get(s.bseCode);
      const quarters = cached ?? (await o.list(s.bseCode));
      if (!cached) o.lists.put(s.bseCode, quarters);
      const latest = quarters.reduce<XbrlQuarter | null>((a, b) => (!a || b.periodEnd > a.periodEnd ? b : a), null);
      if (!latest) {
        out.push({ name: s.name, status: 'not_listed', periodEnd: null, file: null, note: null });
        continue;
      }
      const file = `${s.name.toLowerCase()}-${latest.periodEnd}-bse-${latest.url.split('/').at(-1)}`;
      o.save(file, await o.get(latest.url));
      out.push({ name: s.name, status: 'saved', periodEnd: latest.periodEnd, file, note: cached ? 'list cached today' : null });
    } catch (err) {
      const note = err instanceof Error ? err.message : String(err);
      if (err instanceof SourceBlockedError || err instanceof SourceCoolingError || /403/.test(note)) stopped = note;
      out.push({ name: s.name, status: 'failed', periodEnd: null, file: null, note });
    }
  }
  return out;
}
