import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import type { MetricRow } from '../src/metrics/repo.ts';
import { loadSignalsConfig } from '../src/signals/pat-surprise.ts';
import { AssetQualityShiftRule } from '../src/signals/rules/asset-quality-shift.ts';
import { NiiShiftRule } from '../src/signals/rules/nii-shift.ts';
import { ingestXbrl } from '../src/metrics/ingest.ts';
import { parseResultsXbrl, type XbrlResults } from '../src/xbrl/parse.ts';

// B-07c (D51): the 5 real NSE results XBRL files (Q3 FY25, nsearchives, 25 Oct). Expected values are the facts as filed.

const load = (name: string) => readFileSync(new URL(`./fixtures/xbrl/bfsi/${name}`, import.meta.url), 'utf8');
const parse = (name: string): XbrlResults => {
  const r = parseResultsXbrl(load(name));
  if (r.kind !== 'results') throw new Error(`${name} skipped: ${r.reason}`);
  return r;
};
const v = (r: XbrlResults, m: keyof XbrlResults['metrics']) => r.metrics[m]?.value;

describe('BFSI XBRL on real NSE filings (B-07c)', () => {
  it('HDFCBANK consolidated: owners PAT after minority interest; NPA ratios filed as 0.00 are not stored', () => {
    const r = parse('hdfcbank-2024-12-31-consolidated.xml');
    expect(r).toMatchObject({ sector: 'bank', basis: 'consolidated', periodEnd: '2024-12-31' });
    expect(v(r, 'pat_owners')).toBe(176566100000);
    expect(v(r, 'interest_earned')).toBe(850401700000);
    expect(v(r, 'interest_expended')).toBe(469142800000);
    expect(r.metrics.nii).toEqual({ value: 381258900000, unit: 'INR', method: 'computed' });
    expect(r.metrics.gnpa_pct).toBeUndefined();
    expect(r.metrics.nnpa_pct).toBeUndefined();
    expect(r.warnings).toEqual([expect.stringContaining('gnpa_pct: filed as 0 on consolidated'), expect.stringContaining('nnpa_pct: filed as 0 on consolidated')]);
  });

  it('ICICIBANK consolidated: NPA ratios are fractions as filed (unitRef pure: 0.0196 = 1.96 %)', () => {
    const r = parse('icicibank-2024-12-31-consolidated.xml');
    expect(r.sector).toBe('bank');
    expect(v(r, 'pat_owners')).toBe(128833700000);
    expect(v(r, 'nii')).toBe(244037100000);
    expect(r.metrics.gnpa_pct).toEqual({ value: 0.0196, unit: 'fraction', method: 'xbrl' });
    expect(r.metrics.nnpa_pct).toEqual({ value: 0.0046, unit: 'fraction', method: 'xbrl' });
    expect(r.warnings).toEqual([]);
  });

  it('BAJFINANCE and BAJAJHFL (NBFC entry point) are NBFCs, not banks: nii = InterestEarned − FinanceCosts, no NPA ratios', () => {
    const fin = parse('bajfinance-2024-12-31-consolidated.xml');
    expect(fin).toMatchObject({ sector: 'nbfc', basis: 'consolidated' });
    expect(v(fin, 'pat_owners')).toBe(42465400000);
    expect(v(fin, 'interest_income')).toBe(157682100000);
    expect(fin.metrics.nii).toEqual({ value: 93825800000, unit: 'INR', method: 'computed' });
    expect(fin.metrics.interest_earned).toBeUndefined();
    expect(fin.metrics.gnpa_pct).toBeUndefined();

    const hfl = parse('bajajhfl-2024-12-31-standalone.xml');
    expect(hfl).toMatchObject({ sector: 'nbfc', basis: 'standalone' });
    expect(v(hfl, 'pat_owners')).toBe(5480200000);
    expect(v(hfl, 'nii')).toBe(8060400000);
  });

  it('PAYTM (Ind-AS entry point, no header comment) is the general Ind-AS format, not skipped', () => {
    const r = parse('paytm-2024-12-31-consolidated.xml');
    expect(r).toMatchObject({ format: 'reg33', sector: null, basis: 'consolidated' });
    expect(v(r, 'pat_owners')).toBe(-2083000000);
    expect(v(r, 'revenue_from_operations')).toBe(18278000000);
  });

  it('a consolidated bank filing without an owners-profit concept is skipped, never the pre-minority profit', () => {
    const xml = load('hdfcbank-2024-12-31-consolidated.xml').replace(/<in-bse-fin:ProfitLossAfterTaxesMinorityInterestAndShareOfProfitLossOfAssociates[^]*?<\/in-bse-fin:ProfitLossAfterTaxesMinorityInterestAndShareOfProfitLossOfAssociates>/g, '');
    const r = parseResultsXbrl(xml);
    expect(r.kind).toBe('skipped');
    if (r.kind === 'skipped') expect(r.reason).toMatch(/^unsupported bank XBRL: no owners' profit concept on a consolidated filing/);
  });

  it('ingest: consolidated amounts, NPA ratios from the standalone file when the consolidated one filed 0', async () => {
    const cons = load('hdfcbank-2024-12-31-consolidated.xml');
    const sa = cons
      .replace(/>Consolidated</g, '>Standalone<')
      .replace(/(PercentageOfGrossNpa contextRef="OneD"[^>]*>)0\.00/, '$10.0142')
      .replace(/(PercentageOfNpa contextRef="OneD"[^>]*>)0\.00/, '$10.0046');
    const repo = new MemoryMetricRepo();
    const r = await ingestXbrl({ repo, stockId: 1, sourceDocId: 2, xmls: [sa, cons], log: () => {} });
    expect(r).toMatchObject({ kind: 'written', basis: 'consolidated' });
    const got = Object.fromEntries(repo.rows.map((x) => [x.metricName, x.value]));
    expect(got).toMatchObject({ pat_owners: 176566100000, gnpa_pct: 0.0142, nnpa_pct: 0.0046 });
  });
});

describe('BFSI signals on parsed values (B-07c)', () => {
  // The latest quarter is the real parsed filing (ICICIBANK Q3 FY25); earlier quarters are synthetic, scaled from it.
  const cfg = loadSignalsConfig();
  const quarters = ['2023-09-30', '2023-12-31', '2024-03-31', '2024-06-30', '2024-09-30']; // q−5 … q−1
  const row = (metricName: MetricRow['metricName'], periodEnd: string, value: number): MetricRow => ({
    stockId: 1, periodEnd: new Date(`${periodEnd}T00:00:00Z`), metricName, value, unit: 'INR', sourceDocId: null, method: 'computed',
  });
  async function parsedQuarter() {
    const repo = new MemoryMetricRepo();
    await ingestXbrl({ repo, stockId: 1, sourceDocId: 1, xmls: [load('icicibank-2024-12-31-consolidated.xml')], log: () => {} });
    return repo.rows;
  }

  it('nii_shift fires once: parsed NII 24,403.71 cr is +18 % YoY vs +10 % YoY a quarter earlier', async () => {
    const real = await parsedQuarter();
    const nii = real.find((r) => r.metricName === 'nii')!.value;
    const [q5, q4, , , q1] = quarters;
    const synthetic = [row('nii', q5!, (nii / 1.18) * (1.0 / 1.1)), row('nii', q4!, nii / 1.18), row('nii', q1!, (nii / 1.18) * 1.0)];
    const rule = new NiiShiftRule(cfg.nii_shift);
    const fired = [rule.evaluate({ id: 1 }, [...real, ...synthetic])].filter((s) => s !== null);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.text).toMatch(/^NII \+18\.0 % YoY in the quarter to 2024-12-31, vs \+10\.0 % YoY/);
  });

  it('asset_quality_shift fires once: parsed GNPA 1.96 % vs a synthetic 1.66 % a quarter earlier (+30 bps)', async () => {
    const real = await parsedQuarter();
    const synthetic = [row('gnpa_pct', '2024-09-30', 0.0166), row('nnpa_pct', '2024-09-30', 0.0046)];
    const rule = new AssetQualityShiftRule(cfg.asset_quality_shift);
    const fired = [rule.evaluate({ id: 1 }, [...real, ...synthetic])].filter((s) => s !== null);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.text).toMatch(/^GNPA 1\.96 % \(\+30 bps QoQ\), NNPA 0\.46 % \(\+?0 bps QoQ\) in the quarter to 2024-12-31/);
  });
});
