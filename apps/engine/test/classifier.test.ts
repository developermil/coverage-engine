import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RuleClassifier } from '../src/classify/rules.ts';
import type { DocType } from '../src/sources/types.ts';

// Minimal RFC 4180 reader: quoted fields may contain commas and doubled quotes.
function parseCsv(text: string): string[][] {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g)].map((m) => m[1]!.replace(/^"|"$/g, '').replaceAll('""', '"')));
}

const [header, ...rows] = parseCsv(readFileSync(new URL('./fixtures/classifier/labelled-100.csv', import.meta.url), 'utf8'));
const labelled = rows.map(([scripCode, date, category, title, label]) => ({ scripCode, date, category: category!, title: title!, label: label as DocType }));
const MEASURED: DocType[] = ['RESULTS', 'TRANSCRIPT', 'ANNUAL_REPORT', 'CONCALL_AUDIO'];

describe('RuleClassifier regressions (D20)', () => {
  const classifier = new RuleClassifier();
  // G0 run #1 misses: Q1 FY27 results filed only as generic board outcomes (titles/categories exactly as BSE returns them).
  it.each([
    ['ADANIPORTS 532921 2026-07-29', 'Board Meeting Outcome for Outcome Of Board Meeting'],
    ['BEL 500049 2026-07-27', 'Board Meeting Outcome for Outcome Of Board Meeting Held On 27Th July, 2026.'],
  ])('%s generic board outcome is RESULTS', (_who, title) => {
    expect(classifier.classify(title, 'Board Meeting / Outcome of Board Meeting')).toBe('RESULTS');
  });
});

describe('RuleClassifier on NSE subjects (B-19; category = NSE desc, title = attchmntText)', () => {
  const classifier = new RuleClassifier();
  const MEET = 'Analysts/Institutional Investor Meet/Con. Call Updates';

  it.each([
    // Text exactly as NSE sent it: BPCL 2026-10-23 (probe), the rest from the 2026-10-24 listing of the 20 seed stocks.
    ['Bharat Petroleum Corporation Limited has informed the Exchange about Presentation', MEET, 'INVESTOR_PPT'], // BPCL 23-Oct-2026
    ['Navin Fluorine International Limited has informed the Exchange about Schedule of meet and Presentation', MEET, 'OTHER'], // NAVINFLUOR 30-Sep-2026: a meeting schedule
    ['Adani Ports and Special Economic Zone Limited has informed the Exchange about Schedule of meet', MEET, 'OTHER'], // ADANIPORTS 05-Oct-2026
    ['Adani Ports and Special Economic Zone Limited has informed the Exchange about Transcript', MEET, 'TRANSCRIPT'], // ADANIPORTS 03-Aug-2026
    ['Adani Ports and Special Economic Zone Limited has informed the Exchange about Link of Recording', MEET, 'CONCALL_AUDIO'], // ADANIPORTS 29-Jul-2026
    ['Apollo Hospitals Enterprise Limited has informed the Exchange about Investor Presentation', 'Investor Presentation', 'INVESTOR_PPT'], // APOLLOHOSP 12-Aug-2026
    ['Adani Ports and Special Economic Zone Limited has submitted to the Exchange, the financial results for the period ended Jun 30, 2026.', 'Outcome of Board Meeting', 'RESULTS'], // ADANIPORTS 29-Jul-2026
    ['TVS Motor Company Limited has informed the Exchange regarding Outcome of Board Meeting held on July 21, 2026.', 'Outcome of Board Meeting', 'RESULTS'], // TVSMOTOR 21-Jul-2026, D20
    ["Cipla Limited has informed the Exchange regarding 'Transcript of the 90th Annual General Meeting '.", 'Updates', 'OTHER'], // CIPLA 03-Jul-2026: AGM, not an earnings call
  ])('%s [%s] → %s', (title, category, want) => {
    expect(classifier.classify(title, category)).toBe(want);
  });

  // D34: NSE's "Press Release" / "Change in Management" subjects are not results filings, as BSE's generic
  // "Press Release / Media Release" and "Change in Management" items are OTHER. Rows from the saved 20-stock listing.
  it.each([
    ['Hindustan Petroleum Corporation Limited has informed the Exchange regarding a press release dated July 22, 2026, titled "Unaudited Financial Results for the quarter ended June 30, 2026".', 'Press Release', 'OTHER'], // HINDPETRO 22-Jul-2026
    ['Maruti Suzuki India Limited has informed the Exchange regarding a press release dated July 31, 2026, titled "Maruti Suzuki announces Financial Results for Quarter 1 (April-June), FY 2026-27."', 'Press Release', 'OTHER'], // MARUTI 31-Jul-2026
    ['Sona Blw Precision Forgings Limited has informed the Exchange regarding a revised press release dated July 23, 2026, titled "Press Release on Q1 financial results".', 'Press Release (Revised)', 'OTHER'], // SONACOMS 23-Jul-2026
    ['TVS Motor Company Limited has informed the Exchange regarding a press release dated July 21, 2026, titled "Press release on Un-audited Financial Results (Limited Reviewed) and presentation on financial performance for the quarter ended 30th June 2026".', 'Press Release', 'OTHER'], // TVSMOTOR 21-Jul-2026
    ['Bharat Electronics Limited has informed the Exchange about change in Senior Management.', 'Change in Management', 'OTHER'], // BEL 01-Aug-2026
    // A press release that carries the investor deck stays INVESTOR_PPT (BSE's own title would say so too).
    ['Coforge Limited has informed the Exchange regarding a press release dated July 27, 2026, titled "Intimation of Press Release, Factsheet & Web presentation on the Financial Results of the Company for the quarter ended June 30, 2026".', 'Press Release', 'INVESTOR_PPT'], // COFORGE 28-Jul-2026
  ])('%s [%s] → %s', (title, category, want) => {
    expect(classifier.classify(title, category)).toBe(want);
  });
});

describe('RuleClassifier fixes from the out-of-set spot check (B-04)', () => {
  const classifier = new RuleClassifier();
  const GENERAL = 'Company Update / General';

  it('an annual-report web-link letter written "Web - Link" is OTHER (Maruti 2025-08-05)', () => {
    expect(classifier.classify('Web - Link Of The Annual Report For The Financial Year 2024 - 25', GENERAL)).toBe('OTHER');
  });

  it.each([
    ['L&T 2025-10-29', 'Analyst Presentation.- Q2 / H1 FY26'],
    ['Coforge 2025-12-09', 'Intimation Of Investors Presentation'],
    ['Coforge 2025-07-23', 'Intimation Of Fact Sheet And Web Presentation'],
  ])('%s analyst/investor/web presentation is INVESTOR_PPT', (_who, title) => {
    expect(classifier.classify(title, GENERAL)).toBe('INVESTOR_PPT');
  });

  it("a subsidiary's results update is OTHER (Hindalco/Novelis 2025-11-05)", () => {
    expect(classifier.classify('Update: Q2FY26 Financial Results Of Novelis Inc., (Wholly Owned Subsidiary) Of The Company', GENERAL)).toBe('OTHER');
  });
});

describe('RuleClassifier on labelled-100.csv (B-04)', () => {
  const classifier = new RuleClassifier();
  const predicted = labelled.map((r) => ({ ...r, got: classifier.classify(r.title, r.category) }));

  it('reads 100 labelled rows', () => {
    expect(header).toEqual(['scrip_code', 'date', 'category', 'title', 'label']);
    expect(labelled).toHaveLength(100);
  });

  it('recall ≥ 95 % and precision ≥ 90 % per measured class (INVESTOR_PPT informational)', () => {
    const wrong = predicted.filter((r) => r.got !== r.label);
    for (const r of wrong) console.log(`miss: ${r.scripCode} ${r.date} [${r.category}] "${r.title}" label=${r.label} got=${r.got}`);
    for (const cls of [...MEASURED, 'INVESTOR_PPT' as const]) {
      const tp = predicted.filter((r) => r.label === cls && r.got === cls).length;
      const actual = predicted.filter((r) => r.label === cls).length;
      const claimed = predicted.filter((r) => r.got === cls).length;
      const recall = tp / actual;
      const precision = claimed ? tp / claimed : 0;
      console.log(`${cls}: recall ${tp}/${actual} = ${(recall * 100).toFixed(1)} %, precision ${tp}/${claimed} = ${(precision * 100).toFixed(1)} %`);
      if (MEASURED.includes(cls)) {
        expect(recall, `${cls} recall`).toBeGreaterThanOrEqual(0.95);
        expect(precision, `${cls} precision`).toBeGreaterThanOrEqual(0.9);
      }
    }
  });
});

describe('RuleClassifier on holdout-board-outcomes.csv (D20; labels from the attachments)', () => {
  const [hHeader, ...hRows] = parseCsv(readFileSync(new URL('./fixtures/classifier/holdout-board-outcomes.csv', import.meta.url), 'utf8'));
  const classifier = new RuleClassifier();

  it('RESULTS recall ≥ 95 % and precision ≥ 90 % on board outcomes the rules were not written against', () => {
    expect(hHeader).toEqual(['scrip_code', 'date', 'category', 'title', 'label', 'evidence']);
    const rows = hRows.map(([code, date, category, title, label]) => ({ code, date, label, got: classifier.classify(title!, category!) }));
    for (const r of rows.filter((x) => x.got !== x.label)) console.log(`holdout miss: ${r.code} ${r.date} label=${r.label} got=${r.got}`);
    const tp = rows.filter((r) => r.label === 'RESULTS' && r.got === 'RESULTS').length;
    const actual = rows.filter((r) => r.label === 'RESULTS').length;
    const claimed = rows.filter((r) => r.got === 'RESULTS').length;
    console.log(`holdout RESULTS: recall ${tp}/${actual} = ${((tp / actual) * 100).toFixed(1)} %, precision ${tp}/${claimed} = ${claimed ? ((tp / claimed) * 100).toFixed(1) : '0.0'} %`);
    expect(tp / actual).toBeGreaterThanOrEqual(0.95);
    expect(claimed ? tp / claimed : 0).toBeGreaterThanOrEqual(0.9);
  });
});
