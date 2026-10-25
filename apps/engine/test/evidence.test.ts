import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { verifyQuotes, type QualSignal } from '../src/signals/qual.ts';

// Extracted text (unpdf, B-06) of HUL's Q1 FY26 results, BSE 2025-07-31 (fixtures/pdf/manifest.json: results-hindunilvr-2025-07-31.pdf).
const PAGES = JSON.parse(readFileSync(new URL('./fixtures/text/results-hindunilvr-2025-07-31.pages.json', import.meta.url), 'utf8')) as string[];
const sig = (evidence_page: number, evidence_quote: string): QualSignal => ({ type: 'tone_shift', direction: 'neutral', severity: 2, summary: 's', evidence_page, evidence_quote });

/** 20 quotes that are in the filing, written the way a model returns them: exact, or with the differences B-12 tolerates. */
const REAL: [string, number, string][] = [
  ['exact, across a line break', 1, 'the Board in its meeting held today has approved the Unaudited Standalone and Consolidated Financial Results for the quarter ended 30th June, 2025.'],
  ['exact', 1, 'The Board Meeting commenced at 08:30 A.M. (IST) and the discussion on above item concluded at 09:25 A.M. (IST).'],
  ['exact, negation kept', 3, 'Our conclusion is not modified in respect of this matter with respect to our reliance on the work done by and the report of the other auditor.'],
  ['rupee sign', 3, 'whose financial information reflects total revenues of ₹ 131 crores, total net profit after tax of ₹ 29 crores'],
  ['straight apostrophe for curly', 3, "The Statement includes the Group's share of net loss after tax of ₹ 1 crore"],
  ['exact', 3, 'According to the information and explanations given to us by the management, this interim financial information is not material to the Group.'],
  ['exact', 7, 'Total sales at Rs. 16,323 crores grew by 5% during the quarter.'],
  ['exact', 7, 'EBITDA margin at 22.8% declined by 130 bps vs JQ 24.'],
  ['exact', 7, 'Profit after tax before exceptional items for the quarter at Rs. 2,526 crores (JQ 24: Rs. 2,646 crores) declined by 5%.'],
  ['straight quotes for curly', 7, "USPL is engaged in the business of skin care and hair care under the brand 'Minimalist'."],
  ['cited one page early', 6, 'The Holding Company has completed the aforesaid acquisition on 21st April 2025 for a consideration of Rs. 2,706 crores.'],
  ['British spelling (1 edit)', 7, 'This favourably impacted Profit After Tax growth by 12%.'],
  ['cited one page late', 8, 'Profit After Tax for the quarter at Rs. 2,768 crores (JQ 24: Rs. 2,612 crores) grew by 6%.'],
  ['exact', 7, 'The statutory auditors have issued an unmodified report on the above results.'],
  ['hyphen dropped', 7, 'Reduction in tax expense for the quarter ended 30th June 2025 is pursuant to reestimation of tax provisions'],
  ['trailing ellipsis', 12, 'EBITDA margin at 22.6% declined by 120 bps vs JQ 24...'],
  ['lower case', 12, 'profit after tax for the quarter at rs. 2,732 crores (jq 24: rs. 2,538 crores) grew by 8%.'],
  ['exact', 9, 'nothing has come to our attention that causes us to believe that the accompanying Statement'],
  ['extra whitespace and newline', 12, 'Total sales at Rs.  15,747 crores\n grew by 4% during   the quarter.'],
  ['full stop dropped after Rs', 7, 'reversal of indemnification asset on expiry of underlying income tax provision of Rs 34 crores'],
];

/** 10 quotes that are not in the filing as cited. */
const FABRICATED: [string, number, string][] = [
  ['invented guidance', 7, 'Management expects volume growth to accelerate to double digits in the second half.'],
  ['number changed', 7, 'EBITDA margin at 24.8% declined by 130 bps vs JQ 24.'],
  ['direction word swapped', 7, 'Total sales at Rs. 16,323 crores declined by 5% during the quarter.'],
  ['negation inserted', 1, 'The Board Meeting is not continuing for consideration of other agenda items.'],
  ['negation removed', 3, 'Our conclusion is modified in respect of this matter with respect to our reliance on the work done by and the report of the other auditor.'],
  ['one word changed in a long real passage', 12, 'Reduction in tax expense for the quarter ended 30th June 2025 is pursuant to re-estimation of tax provisions with respect to the potential disallowance of certain expenses pertaining to multiple prior years. This adversely impacted Profit After Tax growth by 13%.'],
  ['real quote cited two pages away', 5, 'The statutory auditors have issued an unmodified report on the above results.'],
  ['real quote, page not in the document', 14, 'Total sales at Rs. 15,747 crores grew by 4% during the quarter.'],
  ['two passages stitched together', 7, 'Total sales at Rs. 16,323 crores grew by 5% during the quarter. Profit After Tax for the quarter at Rs. 2,768 crores grew by 6%.'],
  ['entity swapped', 3, 'We did not review the interim financial information of one (1) subsidiary i.e. Unilever Bangladesh Limited'],
];

describe('evidence matcher (B-12, spec §5 / I3)', () => {
  it('30-quote set: 20/20 real matched, 10/10 fabricated rejected', () => {
    const all = [...REAL.map((x) => ['real', ...x] as const), ...FABRICATED.map((x) => ['fabricated', ...x] as const)];
    const r = verifyQuotes(all.map(([kind, , p, q], i) => ({ ...sig(p, q), summary: `${kind}#${i}` })), PAGES);
    const realMatched = r.kept.filter((k) => k.summary.startsWith('real#')).length;
    const fabricatedRejected = r.dropped.filter((d) => d.signal.summary.startsWith('fabricated#')).length;
    console.log(`B-12: ${all.length} quotes; real matched ${realMatched}/${REAL.length}, fabricated rejected ${fabricatedRejected}/${FABRICATED.length}`);
    for (const d of r.dropped) console.log(`  dropped ${d.signal.summary} p.${d.signal.evidence_page}: ${d.reason}`);
    expect(all).toHaveLength(30);
    expect(realMatched).toBe(20);
    expect(fabricatedRejected).toBe(10);
    expect(r.kept).toHaveLength(20);
    expect(r.dropped).toHaveLength(10);
  });

  it.each(REAL)('real: %s (p.%i)', (_, page, quote) => {
    const r = verifyQuotes([sig(page, quote)], PAGES);
    expect(r.dropped.map((d) => d.reason)).toEqual([]);
    const k = r.kept[0]!;
    expect(Math.abs(k.evidence_page - page)).toBeLessThanOrEqual(1);
    // I3: the kept quote is on the kept page exactly (after normalisation), so the digest never shows the model's variant
    expect(norm(PAGES[k.evidence_page - 1]!)).toContain(norm(k.evidence_quote.replace(/(\.\.\.|…)$/, '')));
  });

  it.each(FABRICATED)('fabricated: %s (p.%i)', (_, page, quote) => {
    const r = verifyQuotes([sig(page, quote)], PAGES);
    expect(r.kept).toEqual([]);
    expect(r.dropped).toHaveLength(1);
  });

  it('reports the page actually matched and the ratio', () => {
    const [early] = verifyQuotes([sig(6, REAL[10]![2])], PAGES).kept;
    expect(early!.match).toEqual({ page: 7, ratio: 1 });
    const [fuzzy] = verifyQuotes([sig(7, 'This favourably impacted Profit After Tax growth by 12%.')], PAGES).kept;
    expect(fuzzy!.match.page).toBe(7);
    expect(fuzzy!.match.ratio).toBeGreaterThanOrEqual(0.9);
    expect(fuzzy!.match.ratio).toBeLessThan(1);
    expect(fuzzy!.evidence_quote).toBe('This favorably impacted Profit After Tax growth by 12%.');
  });

  it('hand-made negatives on a small page set', () => {
    const pages = ['Volumes grew 4%. We expect demand to recover gradually in rural markets.', 'Margins were stable.', 'Nothing else.'];
    const cases: [number, string][] = [
      [1, ''], // empty
      [1, '...'], // only an ellipsis
      [1, 'We expect demand to recover … in rural markets.'], // ellipsis in the middle
      [1, 'We do not expect demand to recover gradually in rural markets.'], // negation
      [1, 'We expect demand to recover gradually in urban markets.'], // short word swapped
      [3, 'Volumes grew 4%.'], // two pages away
      [0, 'Volumes grew 4%.'], // page 0 → only page 1 is ±1 away, and the quote is there
    ];
    const r = verifyQuotes(cases.map(([p, q]) => sig(p, q)), pages);
    expect(r.kept.map((k) => k.evidence_quote)).toEqual(['Volumes grew 4%.']);
    expect(r.dropped).toHaveLength(6);
  });
});

describe('evidence follow-ups (B-12b, D38)', () => {
  const pages = ['Volumes grew 4%. Margins were stable. We expect demand to recover gradually in rural markets.', 'Nothing else.'];

  it('rejects a quote under 6 words unless it has a digit', () => {
    const r = verifyQuotes([sig(1, 'Margins were stable.'), sig(1, 'Volumes grew 4%.'), sig(1, 'We expect demand to recover gradually')], pages);
    expect(r.kept.map((k) => k.evidence_quote)).toEqual(['Volumes grew 4%.', 'We expect demand to recover gradually']);
    expect(r.dropped.map((d) => d.reason)).toEqual(['quote has 3 words (< 6) and no number']);
  });

  it('keeps the model quote next to the filing text on a fuzzy or ±1-page match, not on an exact same-page match', () => {
    const fuzzyQuote = 'This favourably impacted Profit After Tax growth by 12%.';
    const [fuzzy] = verifyQuotes([sig(7, fuzzyQuote)], PAGES).kept;
    expect(fuzzy!.evidence_quote).toBe('This favorably impacted Profit After Tax growth by 12%.');
    expect(fuzzy!.model_quote).toBe(fuzzyQuote);
    const [moved] = verifyQuotes([sig(6, REAL[10]![2])], PAGES).kept;
    expect(moved!.evidence_page).toBe(7);
    expect(moved!.model_quote).toBe(REAL[10]![2]);
    const [exact] = verifyQuotes([sig(7, REAL[6]![2])], PAGES).kept;
    expect(exact!.model_quote).toBeUndefined();
  });
});

const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"').replace(/[‐‑‒–—―−]/g, '-').replace(/\s+/g, '');
