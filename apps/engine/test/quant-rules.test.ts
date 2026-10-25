import { describe, expect, it } from 'vitest';
import type { MetricRow, StoredMetricName } from '../src/metrics/repo.ts';
import { loadSignalsConfig } from '../src/signals/pat-surprise.ts';
import { AssetQualityShiftRule } from '../src/signals/rules/asset-quality-shift.ts';
import { DebtChangeRule } from '../src/signals/rules/debt-change.ts';
import { quantRules } from '../src/signals/rules/index.ts';
import { MarginShiftRule } from '../src/signals/rules/margin-shift.ts';
import { NiiShiftRule } from '../src/signals/rules/nii-shift.ts';
import { PatSurpriseRule } from '../src/signals/rules/pat-surprise.ts';
import { PeReratingRule } from '../src/signals/rules/pe-rerating.ts';
import type { QuantRule } from '../src/signals/rules/types.ts';

const cfg = loadSignalsConfig();
const stock = { id: 1 };
const m = (metricName: StoredMetricName, periodEnd: string, value: number, method: MetricRow['method'] = 'xbrl'): MetricRow => ({
  stockId: 1, periodEnd: new Date(`${periodEnd}T00:00:00Z`), metricName, value, unit: 'INR', sourceDocId: null, method,
});
const asLlm = (rows: MetricRow[]) => rows.map((r) => ({ ...r, method: 'llm' as const }));
const Q = ['2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31', '2026-06-30'] as const; // oldest → newest

/** revenue 1000 every quarter; EBITDA margins as given (fractions), oldest → newest over the last 5 quarters. */
const margins = (...ms: number[]) =>
  ms.flatMap((x, i) => [m('revenue_from_operations', Q[i + 1]!, 1000), m('ebitda', Q[i + 1]!, 1000 * x, 'computed')]);
/** Sep/Mar balance sheets: [periodEnd, borrowings, equity]. */
const bs = (...rows: [string, number, number][]) => rows.flatMap(([d, b, e]) => [m('total_borrowings', d, b), m('equity_owners', d, e)]);
/** Daily pe_ttm for ~3 years (one point per day), flat at `level` with a ±1 wiggle, then the given last points. */
function peSeries(level: number, last: number[], days = 3 * 366): MetricRow[] {
  const end = Date.parse('2026-10-23T00:00:00Z');
  const out: MetricRow[] = [];
  for (let i = days; i >= 1; i--) out.push(m('pe_ttm', new Date(end - (i + last.length) * 86_400_000).toISOString().slice(0, 10), level + (i % 2 ? 1 : -1), 'computed'));
  last.forEach((v, i) => out.push(m('pe_ttm', new Date(end - (last.length - 1 - i) * 86_400_000).toISOString().slice(0, 10), v, 'computed')));
  return out;
}
/** Quarterly NII, oldest → newest over Q[0..5]. */
const nii = (...vs: number[]) => vs.map((v, i) => m('nii', Q[i]!, v));
/** GNPA / NNPA ratios (fractions) for the last two quarters. */
const npa = (g0: number, g1: number, n0: number, n1: number) => [m('gnpa_pct', Q[4], g0), m('gnpa_pct', Q[5], g1), m('nnpa_pct', Q[4], n0), m('nnpa_pct', Q[5], n1)];

interface Case {
  rule: QuantRule;
  fire: [string, MetricRow[], number][]; // name, metrics, expected severity
  quiet: [string, MetricRow[]][];
  short: MetricRow[]; // insufficient history
  strong: MetricRow[]; // would be severity 4 from XBRL; as LLM rows it must give nothing
}

const yoyPat = (prev: number, cur: number) => [m('pat_owners', '2025-06-30', prev), m('pat_owners', '2026-06-30', cur)];

const cases: Case[] = [
  {
    rule: new PatSurpriseRule(cfg.pat_surprise),
    fire: [['+30 % YoY', yoyPat(100, 130), 3], ['−45 % YoY', yoyPat(100, 55), 4]],
    quiet: [['+24 % YoY', yoyPat(100, 124)], ['−19 % YoY', yoyPat(100, 81)]],
    short: [m('pat_owners', '2026-03-31', 100), m('pat_owners', '2026-06-30', 300)],
    strong: yoyPat(100, 300),
  },
  {
    rule: new MarginShiftRule(cfg.margin_shift),
    // margins oldest → newest: Q[1] (year-ago) … Q[5] (latest); QoQ = Q[5] vs Q[4], YoY = Q[5] vs Q[1]
    fire: [['+250 bps QoQ and YoY', margins(0.2, 0.2, 0.2, 0.2, 0.225), 3], ['−500 bps QoQ and YoY', margins(0.25, 0.25, 0.25, 0.25, 0.2), 4]],
    quiet: [['+250 bps QoQ, only +100 bps YoY', margins(0.215, 0.2, 0.2, 0.2, 0.225)], ['+150 bps both', margins(0.2, 0.2, 0.2, 0.2, 0.215)]],
    short: margins(0.2, 0.25).slice(0, 4), // two quarters only, no year-ago quarter
    strong: margins(0.25, 0.25, 0.25, 0.25, 0.1),
  },
  {
    rule: new DebtChangeRule(cfg.debt_change),
    fire: [['borrowings +30 % half on half', bs(['2026-03-31', 100, 1000], ['2026-09-30', 130, 1000]), 3], ['D/E crosses 1.0', bs(['2026-03-31', 900, 1000], ['2026-09-30', 1050, 1000]), 4]],
    quiet: [['borrowings +10 %', bs(['2026-03-31', 100, 1000], ['2026-09-30', 110, 1000])], ['D/E 0.9 → 0.95, +5.6 %', bs(['2026-03-31', 900, 1000], ['2026-09-30', 950, 1000])]],
    short: bs(['2026-09-30', 500, 100]),
    strong: bs(['2026-03-31', 100, 100], ['2026-09-30', 400, 100]),
  },
  {
    rule: new PeReratingRule(cfg.pe_rerating),
    fire: [['P/E jumps above +1.5 σ', peSeries(20, [20, 21.8]), 3], ['P/E crosses its 3-yr median from below', peSeries(20, [19, 20.5]), 3]],
    quiet: [['P/E stays inside its band', peSeries(20, [19, 19.5])], ['P/E already above +1.5 σ yesterday', peSeries(20, [25, 26])]],
    short: peSeries(20, [20, 40], 400),
    strong: peSeries(20, [20, 40]),
  },
  {
    rule: new NiiShiftRule(cfg.nii_shift),
    // YoY growth now = Q[5]/Q[1] − 1; a quarter ago = Q[4]/Q[0] − 1
    fire: [['YoY 10 % → 18 %', nii(100, 100, 100, 100, 110, 118), 3], ['YoY 20 % → 5 %', nii(100, 100, 100, 100, 120, 105), 4]],
    quiet: [['YoY 10 % → 13 %', nii(100, 100, 100, 100, 110, 113)], ['YoY 10 % → 6 %', nii(100, 100, 100, 100, 110, 106)]],
    short: nii(100, 100, 100, 100, 110, 130).slice(2),
    strong: nii(100, 100, 100, 100, 110, 140),
  },
  {
    rule: new AssetQualityShiftRule(cfg.asset_quality_shift),
    fire: [['GNPA +30 bps QoQ', npa(0.02, 0.023, 0.005, 0.005), 3], ['NNPA −40 bps QoQ', npa(0.02, 0.02, 0.01, 0.006), 4]],
    quiet: [['GNPA +20 bps, NNPA +10 bps', npa(0.02, 0.022, 0.005, 0.006)], ['flat', npa(0.02, 0.02, 0.005, 0.005)]],
    short: [m('gnpa_pct', Q[5], 0.05), m('nnpa_pct', Q[5], 0.02)],
    strong: npa(0.02, 0.03, 0.005, 0.015),
  },
];

describe('quant rules (B-13a, spec §5, D45)', () => {
  it('six rules, thresholds from config/signals.yaml', () => {
    expect(quantRules(cfg).map((r) => r.id)).toEqual(['pat_surprise', 'margin_shift', 'debt_change', 'pe_rerating', 'nii_shift', 'asset_quality_shift']);
    expect(cfg).toMatchObject({
      margin_shift: { bps: 200 }, debt_change: { half_on_half: 0.2, de_cross: 1 }, pe_rerating: { sigma: 1.5, years: 3, min_points: 250 },
      nii_shift: { shift_pp: 0.05 }, asset_quality_shift: { gnpa_bps: 25, nnpa_bps: 15 },
    });
  });

  for (const c of cases) {
    describe(c.rule.id, () => {
      for (const [name, rows, severity] of c.fire) {
        it(`fires: ${name} (severity ${severity})`, () => {
          const s = c.rule.evaluate(stock, rows);
          expect(s).toMatchObject({ ruleId: c.rule.id, kind: 'quant', severity });
          expect(s!.text.length).toBeGreaterThan(0);
          expect(s!.payload.periodEnd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        });
      }
      for (const [name, rows] of c.quiet) it(`does not fire: ${name}`, () => expect(c.rule.evaluate(stock, rows)).toBeNull());
      it('insufficient history returns null, never fires', () => expect(c.rule.evaluate(stock, c.short)).toBeNull());
      it('LLM-method metrics never yield a signal, so never severity ≥ 4 (D5)', () => {
        expect(c.rule.evaluate(stock, c.strong)!.severity).toBe(4); // the same numbers from XBRL/computed
        expect(c.rule.evaluate(stock, asLlm(c.strong))).toBeNull();
      });
    });
  }

  it('YoY rules say the prior-year base is as filed a year ago, not restated (0 of 12 XBRL fixtures carry prior-year quarter contexts)', () => {
    expect(new PatSurpriseRule(cfg.pat_surprise).evaluate(stock, yoyPat(100, 130))!.payload.base).toBe('as filed a year ago (not restated)');
    expect(new NiiShiftRule(cfg.nii_shift).evaluate(stock, nii(100, 100, 100, 100, 110, 118))!.payload.base).toBe('as filed a year ago (not restated)');
    expect(new MarginShiftRule(cfg.margin_shift).evaluate(stock, margins(0.2, 0.2, 0.2, 0.2, 0.225))!.payload.base).toBe('as filed a year ago (not restated)');
  });

  it('a P/E rerating fires only on the day it happens (the day after, still above the band, is quiet)', () => {
    const rule = new PeReratingRule(cfg.pe_rerating);
    expect(rule.evaluate(stock, peSeries(20, [20, 25]))).not.toBeNull();
    expect(rule.evaluate(stock, peSeries(20, [20, 25, 25.5]))).toBeNull();
  });

  it('a non-positive base or a loss-making P/E gives no signal', () => {
    expect(new PatSurpriseRule(cfg.pat_surprise).evaluate(stock, yoyPat(-10, 200))).toBeNull();
    expect(new DebtChangeRule(cfg.debt_change).evaluate(stock, bs(['2026-03-31', 0, 1000], ['2026-09-30', 50, 1000]))).toBeNull();
    expect(new PeReratingRule(cfg.pe_rerating).evaluate(stock, peSeries(20, [20, -5]))).toBeNull();
  });
});
