import { describe, expect, it } from 'vitest';
import type { MetricRow, StoredMetricName } from '../src/metrics/repo.ts';
import { loadSignalsConfig } from '../src/signals/pat-surprise.ts';
import { AssetQualityShiftRule } from '../src/signals/rules/asset-quality-shift.ts';
import { CfoDivergenceRule } from '../src/signals/rules/cfo-divergence.ts';
import { DebtChangeRule } from '../src/signals/rules/debt-change.ts';
import { quantRules } from '../src/signals/rules/index.ts';
import { MarginShiftRule } from '../src/signals/rules/margin-shift.ts';
import { NiiShiftRule } from '../src/signals/rules/nii-shift.ts';
import { PatSurpriseRule } from '../src/signals/rules/pat-surprise.ts';
import { PeReratingRule } from '../src/signals/rules/pe-rerating.ts';
import { PromoterChangeRule } from '../src/signals/rules/promoter-change.ts';
import { RevAccelRule } from '../src/signals/rules/rev-accel.ts';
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
/** 9 quarters of revenue: 100 for a year, then 110 (+10 % YoY each quarter), then the latest at `g` YoY. */
const R = ['2024-06-30', '2024-09-30', '2024-12-31', '2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31', '2026-06-30'] as const;
const revG = (g: number) => [100, 100, 100, 100, 110, 110, 110, 110, 110 * (1 + g)].map((v, i) => m('revenue_from_operations', R[i]!, v));
/** Promoter holding and pledged share (fractions) for the last two quarters. */
const sh = (p0: number, p1: number, pl0?: number, pl1?: number) => [
  m('promoter_pct', Q[4], p0), m('promoter_pct', Q[5], p1),
  ...(pl0 === undefined ? [] : [m('promoter_pledged_pct', Q[4], pl0), m('promoter_pledged_pct', Q[5], pl1!)]),
];
/** Year-to-date CFO as filed (Sep = H1, Mar = full year) plus quarterly PAT of 100. */
const cfo = (ytd: [string, number][], patQuarters: string[]) => [...ytd.map(([d, v]) => m('cfo_ytd', d, v)), ...patQuarters.map((d) => m('pat_owners', d, 100))];
const PAT_TO_SEP26 = ['2025-12-31', '2026-03-31', '2026-06-30', '2026-09-30'];
const PAT_TO_MAR26 = ['2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31'];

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
  {
    rule: new RevAccelRule(cfg.rev_accel),
    // YoY growth +10 % in each of the 4 quarters before the latest; the latest at the given YoY
    fire: [['YoY +22 % vs a +10 % trailing-4Q average', revG(0.22), 3], ['YoY −15 % vs +10 %', revG(-0.15), 4]],
    quiet: [['YoY +18 % vs +10 %', revG(0.18)], ['YoY +2 % vs +10 %', revG(0.02)]],
    short: revG(0.4).slice(1), // 8 quarters: the oldest trailing quarter has no year-ago base
    strong: revG(0.4),
  },
  {
    rule: new PromoterChangeRule(cfg.promoter_change),
    fire: [['promoter holding +1.5 pp QoQ', sh(0.5, 0.515), 3], ['new pledge (0 → 5 % of promoter shares)', sh(0.5, 0.5, 0, 0.05), 3]],
    quiet: [['holding +0.5 pp, pledge unchanged', sh(0.5, 0.505, 0.02, 0.02)], ['pledge released (10 % → 5 %)', sh(0.5, 0.5, 0.1, 0.05)]],
    short: [m('promoter_pct', Q[5], 0.6), m('promoter_pledged_pct', Q[5], 0.3)],
    strong: sh(0.55, 0.52),
  },
  {
    rule: new CfoDivergenceRule(cfg.cfo_divergence),
    // halves to Sep 26: H1 FY27 = Sep 26 YTD; H2 FY26 = Mar 26 YTD − Sep 25 YTD; PAT per half = 200
    fire: [
      ['CFO/PAT 0.40 then 0.30 (to Sep)', cfo([['2025-09-30', 100], ['2026-03-31', 180], ['2026-09-30', 60]], PAT_TO_SEP26), 3],
      ['CFO/PAT 0.25 then 0.35 (to Mar)', cfo([['2025-09-30', 50], ['2026-03-31', 120]], PAT_TO_MAR26), 3],
    ],
    quiet: [
      ['CFO/PAT 0.40 then 0.60', cfo([['2025-09-30', 100], ['2026-03-31', 180], ['2026-09-30', 120]], PAT_TO_SEP26)],
      ['CFO/PAT 0.80 both halves', cfo([['2025-09-30', 100], ['2026-03-31', 260], ['2026-09-30', 160]], PAT_TO_SEP26)],
    ],
    short: cfo([['2026-09-30', 20]], PAT_TO_SEP26), // one half only
    strong: cfo([['2025-09-30', 100], ['2026-03-31', 140], ['2026-09-30', 20]], PAT_TO_SEP26),
  },
];

describe('quant rules (B-13a + B-13, spec §5, D45, D68)', () => {
  it('nine rules, thresholds from config/signals.yaml', () => {
    expect(quantRules(cfg).map((r) => r.id)).toEqual([
      'pat_surprise', 'margin_shift', 'debt_change', 'pe_rerating', 'nii_shift', 'asset_quality_shift', 'rev_accel', 'promoter_change', 'cfo_divergence',
    ]);
    expect(cfg).toMatchObject({
      margin_shift: { bps: 200 }, debt_change: { half_on_half: 0.2, de_cross: 1 }, pe_rerating: { sigma: 1.5, years: 3, min_points: 250 },
      nii_shift: { shift_pp: 0.05 }, asset_quality_shift: { gnpa_bps: 25, nnpa_bps: 15 },
      rev_accel: { accel_pp: 0.1 }, promoter_change: { holding_pp: 0.01 }, cfo_divergence: { ratio: 0.5, halves: 2 },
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
    expect(new RevAccelRule(cfg.rev_accel).evaluate(stock, revG(0.22))!.payload.base).toBe('as filed a year ago (not restated)');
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
    const loss = cfo([['2025-09-30', 100], ['2026-03-31', 140], ['2026-09-30', 20]], PAT_TO_SEP26).map((r) => (r.metricName === 'pat_owners' && r.periodEnd.toISOString().startsWith('2026-09') ? { ...r, value: -150 } : r));
    expect(new CfoDivergenceRule(cfg.cfo_divergence).evaluate(stock, loss)).toBeNull(); // H1 PAT −50: CFO/PAT not meaningful
  });

  it('cfo_divergence needs both halves of PAT (4 quarters) and reads only Sep/Mar YTD CFO (March fiscal year)', () => {
    const rule = new CfoDivergenceRule(cfg.cfo_divergence);
    expect(rule.evaluate(stock, cfo([['2025-09-30', 100], ['2026-03-31', 140], ['2026-09-30', 20]], PAT_TO_SEP26.slice(1)))).toBeNull();
    expect(rule.evaluate(stock, cfo([['2025-12-31', 10], ['2026-06-30', 10]], PAT_TO_SEP26))).toBeNull();
  });

  it('promoter_change: a new pledge fires on its own; with no pledge rows only the holding is checked', () => {
    expect(new PromoterChangeRule(cfg.promoter_change).evaluate(stock, sh(0.5, 0.5, 0.01, 0.03))).toMatchObject({ severity: 3, payload: { newPledge: true } });
    expect(new PromoterChangeRule(cfg.promoter_change).evaluate(stock, sh(0.5, 0.5))).toBeNull();
  });
});
