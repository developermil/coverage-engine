import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// B-07 fixtures: committed XBRL files + expected values read from the results PDFs (not from the XBRL).
const DIR = new URL('./fixtures/xbrl/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', DIR), 'utf8')) as { xbrl: { name: string; sha256: string }[] };
const [header, ...lines] = readFileSync(new URL('expected-80.csv', DIR), 'utf8').trim().split('\n');
const rows = lines.map((l) => {
  const [stock, quarter, format, metric, value] = l.split(',');
  return { stock: stock!, quarter: quarter!, format: format!, metric: metric!, value: Number(value) };
});
const METRICS = ['revenue_from_operations', 'total_expenses', 'depreciation_amortisation', 'finance_costs', 'ebitda', 'pat_owners', 'eps_diluted', 'total_borrowings'];

describe('B-07 XBRL fixtures', () => {
  it('committed XBRL files match the manifest sha256 (10 files, 5 stocks × 2 quarters)', () => {
    expect(manifest.xbrl).toHaveLength(10);
    for (const f of manifest.xbrl) {
      expect(createHash('sha256').update(readFileSync(new URL(f.name, DIR))).digest('hex'), f.name).toBe(f.sha256);
    }
  });

  it('expected values: 8 metrics per stock-quarter, ebitda = revenue − total expenses + finance costs + D&A', () => {
    expect(header).toBe('stock,quarter,format,metric,value,unit,basis,pdf_page,note');
    const groups = Map.groupBy(rows, (r) => `${r.stock} ${r.quarter}`);
    for (const [key, g] of groups) {
      expect(g.map((r) => r.metric).sort(), key).toEqual([...METRICS].sort());
      const v = Object.fromEntries(g.map((r) => [r.metric, r.value]));
      expect(v.ebitda, key).toBeCloseTo(v.revenue_from_operations! - v.total_expenses! + v.finance_costs! + v.depreciation_amortisation!, 2);
    }
  });
});
