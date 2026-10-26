import { RequestCapError } from '../sources/http.ts';
import type { DocType, FilingRef, Stock } from '../sources/types.ts';
import { unionCoverage } from './discover.ts';

/** B-21: the filings the miss audit checks; a miss of any other type does not fail G3. */
export const AUDIT_TYPES: readonly DocType[] = ['RESULTS', 'TRANSCRIPT', 'ANNUAL_REPORT'];

/** mulberry32: a small seeded PRNG, so `--seed` repeats a sample. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** n distinct stocks, Fisher–Yates with the seed; all of them when there are fewer. */
export function sampleStocks<T>(stocks: T[], n: number, seed: number): T[] {
  const a = [...stocks];
  const rand = rng(seed);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a.slice(0, n);
}

export interface AuditRow {
  symbol: string;
  listed: number;
  viaBse: number;
  viaNse: number;
  missed: FilingRef[];
  note?: string;
}

/**
 * B-21 (G3): each sampled stock's per-stock BSE listing (RESULTS / TRANSCRIPT / AR) against the stored documents, as
 * `discover --compare` counts it (D35 union: the BSE NEWSID stored, or a stored NSE doc filed within 15 min). A stock the
 * request cap left unasked is listed as not audited (never as 0 missed); a block is rethrown and stops the audit.
 */
export async function runAudit(o: {
  stocks: Stock[];
  since: Date;
  until: Date;
  list: (stock: Stock) => Promise<FilingRef[]>;
  stored: (stockId: number) => Promise<{ source: string; sourceId: string; filedAt: Date }[]>;
}): Promise<{ rows: AuditRow[]; audited: number; missedTotal: number; notAudited: number }> {
  const rows: AuditRow[] = [];
  for (const s of o.stocks) {
    const symbol = s.nseSymbol ?? s.bseCode ?? s.isin;
    let per: FilingRef[];
    try {
      per = (await o.list(s)).filter((f) => AUDIT_TYPES.includes(f.docType) && f.filedAt >= o.since && f.filedAt <= o.until);
    } catch (err) {
      if (!(err instanceof RequestCapError)) throw err;
      rows.push({ symbol, listed: 0, viaBse: 0, viaNse: 0, missed: [], note: `not audited (${err.message})` });
      continue;
    }
    const stored = await o.stored(s.id);
    const u = unionCoverage(per, new Set(stored.filter((x) => x.source === 'bse').map((x) => x.sourceId)), stored.filter((x) => x.source === 'nse').map((x) => x.filedAt));
    rows.push({ symbol, listed: per.length, viaBse: u.viaBse, viaNse: u.viaNse, missed: u.missed });
  }
  const audited = rows.filter((r) => !r.note);
  return { rows, audited: audited.length, missedTotal: audited.reduce((n, r) => n + r.missed.length, 0), notAudited: rows.length - audited.length };
}
