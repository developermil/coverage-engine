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
