import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { jaccard, mergeQualDuplicates, type QualRow } from '../src/signals/merge.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/signals/idfcfirstb-q1fy27-transcript-twice.json', import.meta.url), 'utf8')) as {
  rows: (Omit<QualRow, 'filedAt'> & { filedAt: string })[];
};
const idfc: QualRow[] = fixture.rows.map((r) => ({ ...r, filedAt: new Date(r.filedAt) }));
let nextId = 1000;
const row = (p: Partial<QualRow>): QualRow => ({
  id: nextId++, stockId: 1, ruleId: 'guidance_up', severity: 3, page: 1, quote: 'q', docId: 1, docType: 'TRANSCRIPT', filedAt: new Date('2026-07-31T08:00:00Z'), ...p,
});

describe('qual signal merge before scoring (D91)', () => {
  it('the real IDFCFIRSTB trio: one quote twice, the ROA upgrade and the margin guidance each from both filings', () => {
    const { dupOf, filings } = mergeQualDuplicates(idfc);
    // 144 = 158 (same quote p.10, sev 4 both: 158's filing, 07:37 UTC, is the earlier); 145 ~ 160 (p.9, one per filing; 160 sev 4);
    // 146 ~ 159 (p.10, the one left per filing once 144/158 matched; 159 sev 3 > 146 sev 2); 147 and 161 stand alone
    expect(Object.fromEntries(dupOf)).toEqual({ 144: 158, 158: null, 145: 160, 160: null, 146: 159, 159: null, 147: null, 161: null });
    expect([158, 160, 159, 147, 161].map((id) => filings.get(id))).toEqual([2, 2, 2, 1, 1]);
  });

  it('keeps the highest severity, then the earliest filing, then the longest quote', () => {
    const late = row({ severity: 4, quote: 'margin could improve to 5.8%', docId: 2, filedAt: new Date('2026-07-31T09:00:00Z') });
    const early = row({ severity: 4, quote: 'margin  could improve to 5.8%', docId: 3, filedAt: new Date('2026-07-31T07:00:00Z') });
    const low = row({ severity: 2, quote: 'Margin could improve to 5.8%', docId: 4, filedAt: new Date('2026-07-30T07:00:00Z') });
    const { dupOf, filings } = mergeQualDuplicates([late, early, low]);
    expect([dupOf.get(late.id), dupOf.get(early.id), dupOf.get(low.id)]).toEqual([early.id, null, early.id]);
    expect(filings.get(early.id)).toBe(3);
  });

  it('two different facts of one type are not merged: same page of one filing, or other quotes on other pages', () => {
    const [credit, margin] = [idfc.find((r) => r.id === 144)!, idfc.find((r) => r.id === 146)!]; // one filing, p.10, guidance_up
    expect(jaccard(credit.quote!, margin.quote!)).toBeLessThan(0.8);
    expect([...mergeQualDuplicates([credit, margin]).dupOf.values()]).toEqual([null, null]);
    const a = row({ page: 3, quote: 'loan growth guidance raised to 20%', docId: 5 });
    const b = row({ page: 7, quote: 'dividend payout to rise next year', docId: 6 });
    expect([...mergeQualDuplicates([a, b]).dupOf.values()]).toEqual([null, null]);
  });

  it('the page rule needs the same doc type, the same quarter and one signal per filing on that page; other types never merge', () => {
    const t = row({ page: 5, quote: 'credit cost lower than guided', docId: 7 });
    const deck = row({ page: 5, quote: 'deposits grew 25% YoY', docId: 8, docType: 'INVESTOR_PPT' });
    const nextQ = row({ page: 5, quote: 'credit cost to stay benign', docId: 9, filedAt: new Date('2026-10-31T08:00:00Z') });
    const otherType = row({ page: 5, quote: 'credit cost lower than guided', docId: 10, ruleId: 'tone_shift' });
    const { dupOf } = mergeQualDuplicates([t, deck, nextQ, otherType]);
    expect([...dupOf.values()]).toEqual([null, null, null, null]);
    const twoOnPage = [row({ page: 6, quote: 'aa bb', docId: 11 }), row({ page: 6, quote: 'cc dd', docId: 11 }), row({ page: 6, quote: 'ee ff', docId: 12 })];
    expect([...mergeQualDuplicates(twoOnPage).dupOf.values()]).toEqual([null, null, null]); // ambiguous on doc 11
  });

  it('real pairs on the same page of two filings that state other facts are not merged (quote overlap < 0.4)', () => {
    const f = JSON.parse(readFileSync(new URL('./fixtures/signals/same-page-other-facts.json', import.meta.url), 'utf8')) as {
      rows: (Omit<QualRow, 'filedAt' | 'stockId'> & { stockId: string; filedAt: string })[];
    };
    const symbols = [...new Set(f.rows.map((r) => r.stockId))];
    const rows: QualRow[] = f.rows.map((r) => ({ ...r, stockId: symbols.indexOf(r.stockId), filedAt: new Date(r.filedAt) }));
    expect(rows).toHaveLength(10);
    expect([...mergeQualDuplicates(rows).dupOf.values()].filter((v) => v !== null)).toEqual([]);
  });
});
