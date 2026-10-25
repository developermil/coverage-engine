import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import { ingestXbrl } from '../src/metrics/ingest.ts';
import { ixbrlToInstance } from '../src/xbrl/ixbrl.ts';
import { parseResultsXbrl, type XbrlResults } from '../src/xbrl/parse.ts';

// B-07c insurer: SBILIFE Q1 FY27 IFLI inline XBRL (BSE, in-capmkt 2025-01-31, saved 25 Oct, 0c421be). Expected values are the
// facts as filed (Lakhs × 10^5 → INR; pure ratios with scale −2 → fractions).

const html = readFileSync(new URL('./fixtures/xbrl/bfsi/sbilife-2026-06-30-bse-ifli.html', import.meta.url), 'utf8');
const parse = (src: string): XbrlResults => {
  const r = parseResultsXbrl(ixbrlToInstance(src));
  if (r.kind !== 'results') throw new Error(`skipped: ${r.reason}`);
  return r;
};

describe('insurer IFLI XBRL (B-07c, SBILIFE)', () => {
  it('routes by the IFLI schema entry point and reads every insurer metric the file carries', () => {
    const r = parse(html);
    expect(r).toMatchObject({ sector: 'insurer', basis: 'standalone', periodStart: '2026-04-01', periodEnd: '2026-06-30', rounding: 'Lakhs' });
    expect(r.metrics).toEqual({
      gross_premium: { value: 212896552000, unit: 'INR', method: 'xbrl' },
      net_premium_earned: { value: 200782091000, unit: 'INR', method: 'xbrl' },
      pat_owners: { value: 7249331000, unit: 'INR', method: 'xbrl' },
      eps_diluted: { value: 7.22, unit: 'INR/share', method: 'xbrl' },
      solvency_ratio: { value: 1.96, unit: 'fraction', method: 'xbrl' },
      persistency_13m: { value: 0.8435, unit: 'fraction', method: 'xbrl' },
      persistency_25m: { value: 0.7675, unit: 'fraction', method: 'xbrl' },
      persistency_37m: { value: 0.7091, unit: 'fraction', method: 'xbrl' },
      persistency_49m: { value: 0.679, unit: 'fraction', method: 'xbrl' },
      persistency_61m: { value: 0.591, unit: 'fraction', method: 'xbrl' },
      conservation_ratio: { value: 0.879, unit: 'fraction', method: 'xbrl' },
      expenses_of_management_ratio: { value: 0.1205, unit: 'fraction', method: 'xbrl' },
    });
    // D5: APE and VNB are not XBRL concepts; null with a reason, never from the LLM.
    expect(r.absent).toEqual({ ape: 'not in XBRL', vnb: 'not in XBRL' });
    expect(r.warnings).toEqual([]);
  });

  it('the schema alone routes to the insurer parser (no premium concept needed)', () => {
    const r = parseResultsXbrl(ixbrlToInstance(html.replace(/name='in-capmkt:(GrossPremiumIncome|NetPremiumIncome)'/g, "name='in-capmkt:X$1'")));
    expect(r).toMatchObject({ kind: 'results', sector: 'insurer' });
  });

  it('a ratio whose unitRef is not pure is not stored', () => {
    const r = parse(html.replace(/(name='in-capmkt:SolvencyRatio'[^>]*unitRef=)'pure'/, "$1'INR'"));
    expect(r.metrics.solvency_ratio).toBeUndefined();
    expect(r.warnings).toEqual([expect.stringMatching(/^solvency_ratio: unitRef "INR" is not pure; not stored/)]);
  });

  it('conservation and expenses-of-management ratios equal the printed facts (87.90, 12.05 with scale −2)', () => {
    const r = parse(html);
    const printed = (concept: string) => Number(html.match(new RegExp(`name='in-capmkt:${concept}'[^>]*>([^<]+)<`))![1]) / 100;
    expect(r.metrics.conservation_ratio?.value).toBeCloseTo(printed('ConservationRatio'), 12);
    expect(r.metrics.expenses_of_management_ratio?.value).toBeCloseTo(printed('ExpensesOfManagementRatio'), 12);
    expect(r.metrics.conservation_ratio?.value).toBe(0.879);
    expect(r.metrics.expenses_of_management_ratio?.value).toBe(0.1205);
  });

  it('ingest writes 12 metric rows (no row for APE / VNB)', async () => {
    const repo = new MemoryMetricRepo();
    const res = await ingestXbrl({ repo, stockId: 1, sourceDocId: 2, xmls: [ixbrlToInstance(html)], log: () => {} });
    expect(res).toEqual({ kind: 'written', basis: 'standalone', periodEnd: '2026-06-30', rows: 12 });
    expect(repo.rows.map((r) => r.metricName)).not.toContain('ape');
  });
});
