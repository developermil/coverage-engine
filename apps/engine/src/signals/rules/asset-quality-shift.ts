import type { MetricRow } from '../../metrics/repo.ts';
import { bps, quartersBack, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

/**
 * D45 `asset_quality_shift` (BFSI): gross NPA ratio moves ≥ `gnpa_bps` QoQ, or net NPA ratio ≥ `nnpa_bps` QoQ (up = worse).
 * Reads metrics `gnpa_pct` / `nnpa_pct` (fractions, XBRL); nothing writes them yet (the B-07 parser skips bank XBRL).
 */
export class AssetQualityShiftRule implements QuantRule {
  readonly id = 'asset_quality_shift';
  private readonly cfg: { gnpa_bps: number; nnpa_bps: number };

  constructor(cfg: { gnpa_bps: number; nnpa_bps: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const qoq = (name: 'gnpa_pct' | 'nnpa_pct') => {
      const s = series(metrics, name);
      const prev = s[0] && quartersBack(s, s[0], 1);
      return s[0] && prev ? { cur: s[0], delta: s[0].value - prev.value } : undefined;
    };
    const g = qoq('gnpa_pct');
    const n = qoq('nnpa_pct');
    const gT = this.cfg.gnpa_bps / 10_000;
    const nT = this.cfg.nnpa_bps / 10_000;
    const gHit = g !== undefined && Math.abs(g.delta) >= gT;
    const nHit = n !== undefined && Math.abs(n.delta) >= nT;
    if (!gHit && !nHit) return null;
    const periodEnd = ymd((gHit ? g : n)!.cur.periodEnd);
    const parts = [
      g ? `GNPA ${(g.cur.value * 100).toFixed(2)} % (${bps(g.delta)} QoQ)` : '',
      n ? `NNPA ${(n.cur.value * 100).toFixed(2)} % (${bps(n.delta)} QoQ)` : '',
    ].filter(Boolean);
    const strong = (g !== undefined && Math.abs(g.delta) >= 2 * gT) || (n !== undefined && Math.abs(n.delta) >= 2 * nT);
    return signal(this.id, strong, `${parts.join(', ')} in the quarter to ${periodEnd} (XBRL)`, { periodEnd, gnpaDelta: g?.delta ?? null, nnpaDelta: n?.delta ?? null });
  }
}
