import { normaliseForMatch } from './qual.ts';

/** A stored qual signal with the filing it cites, as the merge reads it (D91). */
export interface QualRow {
  id: number;
  stockId: number;
  ruleId: string;
  severity: number;
  page: number | null;
  quote: string | null;
  docId: number | null;
  docType: string | null;
  filedAt: Date | null;
}

/** D91: two quotes whose word sets overlap this much (token Jaccard) state the same fact. */
export const QUOTE_JACCARD = 0.8;
/**
 * D91: the page rule also needs this much quote overlap. Without it, 4 of the 7 page-rule merges on ce_nse26 (27 Oct) were
 * two facts on one page of two filings (overlap 0.00–0.17); the IDFCFIRSTB refiled transcript's pairs overlap 0.44 and 0.53.
 */
export const PAGE_JACCARD = 0.4;

const IST_MS = 5.5 * 3_600_000;
const tokens = (q: string) => new Set(q.toLowerCase().match(/[a-z0-9]+(?:\.[0-9]+)?/g) ?? []);
const quarterOf = (d: Date) => {
  const ist = new Date(d.getTime() + IST_MS);
  return `${ist.getUTCFullYear()}Q${Math.floor(ist.getUTCMonth() / 3) + 1}`;
};

export function jaccard(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size && !y.size) return 1;
  let both = 0;
  for (const t of x) if (y.has(t)) both++;
  return both / (x.size + y.size - both);
}

const sameQuote = (a: QualRow, b: QualRow) =>
  a.quote !== null && b.quote !== null && (normaliseForMatch(a.quote) === normaliseForMatch(b.quote) || jaccard(a.quote, b.quote) >= QUOTE_JACCARD);

/** The row kept for a group: highest severity, then the earliest filing, then the longest quote, then the lowest id. */
const better = (a: QualRow, b: QualRow) =>
  b.severity - a.severity ||
  (a.filedAt?.getTime() ?? Infinity) - (b.filedAt?.getTime() ?? Infinity) ||
  (b.quote?.length ?? 0) - (a.quote?.length ?? 0) ||
  a.id - b.id;

/**
 * D91: within a stock, qual signals of one type that state the same fact are merged before scoring. Same fact = the quotes
 * match after normalising whitespace and case, or overlap ≥ 80 % (token Jaccard); or, for signals still unmatched, the
 * same page of another filing of the same doc type in the same (IST) quarter, when each filing has exactly one such
 * signal on that page (two signals of one type on one page of one filing are two facts) and the quotes overlap ≥ 40 %.
 * Returns, per row id, the id it is a duplicate of (null for the row kept), and per kept id the number of filings cited.
 */
export function mergeQualDuplicates(rows: QualRow[]): { dupOf: Map<number, number | null>; filings: Map<number, number> } {
  const parent = new Map(rows.map((r) => [r.id, r.id]));
  const find = (id: number): number => {
    const p = parent.get(id)!;
    if (p === id) return id;
    const root = find(p);
    parent.set(id, root);
    return root;
  };
  const union = (a: number, b: number) => parent.set(find(a), find(b));

  for (const group of Map.groupBy(rows, (r) => `${r.stockId}|${r.ruleId}`).values()) {
    for (const [i, a] of group.entries()) for (const b of group.slice(i + 1)) if (sameQuote(a, b)) union(a.id, b.id);

    const size = Map.groupBy(group, (r) => find(r.id));
    const single = group.filter((r) => size.get(find(r.id))!.length === 1 && r.page !== null && r.docId !== null && r.filedAt !== null);
    for (const onPage of Map.groupBy(single, (r) => `${r.docType}|${r.page}|${quarterOf(r.filedAt!)}`).values()) {
      const perDoc = [...Map.groupBy(onPage, (r) => r.docId).values()].filter((rs) => rs.length === 1).map((rs) => rs[0]!);
      for (const r of perDoc.slice(1)) if (r.quote && perDoc[0]!.quote && jaccard(r.quote, perDoc[0]!.quote) >= PAGE_JACCARD) union(perDoc[0]!.id, r.id);
    }
  }

  const dupOf = new Map<number, number | null>();
  const filings = new Map<number, number>();
  for (const members of Map.groupBy(rows, (r) => find(r.id)).values()) {
    const keep = [...members].sort(better)[0]!;
    for (const m of members) dupOf.set(m.id, m.id === keep.id ? null : keep.id);
    filings.set(keep.id, new Set(members.map((m) => m.docId)).size);
  }
  return { dupOf, filings };
}
