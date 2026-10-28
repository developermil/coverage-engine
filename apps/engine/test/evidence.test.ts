import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { normaliseForMatch, numbersOnlyQuote, verifyQuotes, type QualSignal } from '../src/signals/qual.ts';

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
    expect(normaliseForMatch(PAGES[k.evidence_page - 1]!)).toContain(normaliseForMatch(k.evidence_quote.replace(/(\.\.\.|…)$/, '')));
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


// D99 item 1 / D100: both sides normalised (NFKC, quotes, dashes, ₹ / Rs. / INR, whitespace, hyphenated line breaks,
// <br> tags, case); nothing fuzzier than B-12 already was.
describe('quote normalisation (D99 item 1, D100)', () => {
  // Excerpts of the extracted text (ce_nse26) of the 4 G2 predictions counted "quote not found" (Milind: the quote is on the cited page).
  // S32: normalisation does not reach them; 2 are D38 short quotes, 2 are OCR-garbled text layers (ellective Aprtl,
  // opproprioted). Pinned as dropped with the reason until Milind rules (S32 report Q1); a fix there flips these.
  const MILIND: [string, string[], number, string, string][] = [
    ['CHOLAFIN deck p.7', ['', '', '', '', '', '', '2026\n• Launched Gold loan\nbusiness.\n• Total AUM crossed ₹2.42\nlakh Cr.'], 7, 'Launched Gold loan business.', 'quote has 4 words (< 6) and no number'],
    ['IDFCFIRSTB deck p.47', [...Array(46).fill(''), 'minimal impact of 2 bps on ROA in steady state\nNIM bridge and estimated recovery\n-16 bps'], 47, 'NIM bridge and estimated recovery', 'quote has 5 words (< 6) and no number'],
    ['FEDERALBNK results p.7', [...Array(6).fill(''), "a.ross aI\nemployee share-based comp€nsation schemes, the Bank changed its accounting policy, ellective Aprtl 01, 2025, from Intrinsic Vatue Method ro Fair vatue Method for\nstock options granted to all its employees. The fak value"], 7, 'the Bank changed its accounting policy, effective April 01, 2025, from Intrinsic Value Method to Fair Value Method for stock options granted to all its employees.', 'quote not found on page 7/6: word "effective" not in the passage'],
    ['IOB results p.18', [...Array(17).fill(''), '29. During the holf yeor ended September 30, 2026, the Bonk opproprioted its\noccumuloted losses of <8,73,334.22 Lokhs os of Morch 31, 2026, ogoinst on\nequivolent bolonce stonding to the credit of the Shore Premium Account\npursuont to'], 18, 'the Bank appropriated its accumulated losses of ₹8,73,334.22 Lakhs as of March 31, 2026, against an equivalent balance standing to the credit of the Share Premium Account', 'quote not found on page 18/17: best ratio 0.88 < 0.9'],
  ];
  it.each(MILIND)("Milind's row %s: on the cited page, still dropped (decision pending)", (_, pages, page, quote, reason) => {
    const r = verifyQuotes([sig(page, quote)], pages);
    expect(r.dropped.map((d) => d.reason)).toEqual([reason]);
  });

  const page = 'Total income at Rs. 1,245 crore. Our gold loan busi-\nness grew 40% YoY.\nThe pipeline is INR 1,00,000 crores of sanctioned, but not disbursed loans.';
  const OK: [string, string][] = [
    ['₹ for Rs.', 'Total income at ₹1,245 crore. Our gold loan business grew 40% YoY.'],
    ['INR glued to the number', 'The pipeline is INR1,00,000 crores of sanctioned, but not disbursed loans.'],
    ['₹ for INR', 'The pipeline is ₹ 1,00,000 crores of sanctioned, but not disbursed loans.'],
    ['hyphenated line break joined', 'Our gold loan business grew 40% YoY.'],
    ['line-break hyphen copied as "busi- ness"', 'Our gold loan busi- ness grew 40% YoY.'],
    ['trailing </br> from the model', 'The pipeline is INR 1,00,000 crores of sanctioned, but not disbursed loans.</br>'],
    ['case and ₹ with a space', 'TOTAL INCOME AT ₹ 1,245 CRORE.'],
  ];
  it.each(OK)('matches: %s', (_, quote) => {
    const r = verifyQuotes([sig(1, quote)], [page]);
    expect(r.dropped.map((d) => d.reason)).toEqual([]);
    expect(r.kept[0]!.match.ratio).toBe(1);
    expect(r.kept[0]!.evidence_quote).not.toContain('</br>');
  });

  // S36: the 5 rows doctor I3 failed on the VM after D100 (ce_nse26 stored quotes, page text excerpts). A real hyphen
  // that falls at a line break ("year-\non-year") was joined on the page only, so the quote's "year-on-year" no longer read the same.
  const I3_ROWS: [string, string, string][] = [
    ['signal 115, doc 272 p.6', ' newer geographies. Gold loan business grew by 130% year-\non-year and 15% quarter-on-quarter to reach INR4,500 crores.\nWe initiated', 'Gold loan business grew by 130% year-on-year and 15% quarter-on-quarter to reach INR4,500 crores.'],
    ['signal 180, doc 1563 p.6', 'g business momentum\nJioBlackRock Broking: Launched self-directed investing platform, featuring introductory zero-\nbrokerage plan across stocks, ETFs, and IPOs**', 'JioBlackRock Broking: Launched self-directed investing platform, featuring introductory zero-'],
    ['signal 368, doc 459 p.5', 'ments. Accordingly, the company has filed an application to re-\ncategorise the Company into an Unregistered Core Investment Company (C IC) and the same is currently under review by the\nReserve Bank of India (RBI).\n', 'the company has filed an application to re-categorise the Company into an Unregistered Core Investment Company (C IC) and the same is currently under review by the Reserve Bank of India (RBI).'],
    ['signal 2011, doc 234 p.10', '\n+Protect\nINSURANCE\nJV with LivWell Holdings - tech-\nled, curated life insurance\nproducts\n2026\n', 'JV with LivWell Holdings - tech-led, curated life insurance products'],
    ['signal 2258, doc 210 p.11', '\nplatform journey -\nformed a JV with\nLivWell Holdings to\nbuild a tech-led, AI-\npowered life\ninsurance business\nReceived', 'formed a JV with LivWell Holdings to build a tech-led, AI-powered life insurance business'],
  ];
  it.each(I3_ROWS)('I3 row %s: the stored quote reads the same as its page (exact)', (_, text, quote) => {
    expect(normaliseForMatch(text)).toContain(normaliseForMatch(quote));
    expect(verifyQuotes([sig(1, quote)], [text]).kept[0]?.match.ratio).toBe(1);
  });

  it('still rejects a quote that is not in the filing, and a real quote more than ±1 page away', () => {
    const pages = [page, 'Nothing.', 'Nothing.'];
    const r = verifyQuotes([sig(1, 'Our gold loan business grew 60% YoY and we expect it to double.'), sig(3, 'Our gold loan business grew 40% YoY.')], pages);
    expect(r.kept).toEqual([]);
    expect(r.dropped.map((d) => d.reason)).toEqual([expect.stringContaining('quote not found on page 1/2'), expect.stringContaining('quote not found on page 3/2')]);
  });
});

// D101 R1: a qual quote that is a table row or bare numbers is not evidence. The 9 ✗ rows of .review/precision-s32.md R1
// (stored quotes, ce_nse26); every expected signal in eval/filings/ is a negative (none may be dropped).
describe('table-row / numbers quotes (D101 R1)', () => {
  const TABLE_ROWS: [string, number, string][] = [
    ['AXISBANK', 16, 'Total Advances excl. loans from the Bank for FCNR (B) deposits 13,29,968 19.1% 5.4%'],
    ['AXISBANK', 20, '3.46% 3.36%'],
    ['CANBK', 45, 'Advances Growth (Global) 11%-12% 19.46%'],
    ['KOTAKBANK', 14, 'Customer Assets (A + B) 626,801 509,399 570,901 23% 10%'],
    ['KOTAKBANK', 12, 'CASA Ratio 38.2% 42.3% 40.3%'],
    ['MAHABANK', 6, 'Overseas Advances 888 3,517 6,142 8,106 18,095'],
    ['MAHABANK', 12, 'Recovery in written off accounts 281 305 737 163 503 1,042 107 1,423'],
    ['MAHABANK', 7, 'CASA % 50.35 49.54 52.51 48.51 46.47'],
    ['SBIFUNDS', 26, 'VII. Profit / (loss) for the period 6,935 7,408 -6% 15,663 15,858 -1% 30,513'],
  ];

  it.each(TABLE_ROWS)('drops %s p%i as a table row / numbers (the quote is on the page)', (_stock, page, quote) => {
    const pages = Array.from({ length: page }, (_, i) => (i === page - 1 ? `Header\n${quote}\nFooter` : ''));
    expect(numbersOnlyQuote(quote)).toBe(true);
    const r = verifyQuotes([sig(page, quote)], pages, { prose: true });
    expect(r.kept).toEqual([]);
    expect(r.dropped.map((d) => d.reason)).toEqual(['table row / numbers']);
    expect(verifyQuotes([sig(page, quote)], pages).kept).toHaveLength(1); // a checklist answer (B-27) may still quote a table
  });

  it('drops no expected signal of the eval set', () => {
    const dir = new URL('../../../eval/filings/', import.meta.url);
    const quotes = readdirSync(dir).flatMap((f) => ((parse(readFileSync(new URL(f, dir), 'utf8')) as { expected_signals: { quote: string }[] }).expected_signals ?? []).map((e) => e.quote));
    expect(quotes.length).toBeGreaterThanOrEqual(57);
    expect(quotes.filter(numbersOnlyQuote)).toEqual([]);
  });
});
