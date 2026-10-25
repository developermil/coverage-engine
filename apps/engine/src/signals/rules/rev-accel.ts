import type { MetricRow } from '../../metrics/repo.ts';
import { AS_FILED, pct, quartersBack, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

/**
 * spec §5 `rev_accel`: YoY revenue growth this quarter differs from the average YoY growth of the 4 quarters before it by
 * ≥ `accel_pp`. Needs 9 quarters (q … q−8; each of the 5 growths has its year-ago base); fewer gives no signal (D68).
 */
export class RevAccelRule implements QuantRule {
  readonly id = 'rev_accel';
  private readonly cfg: { accel_pp: number };

  constructor(cfg: { accel_pp: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const rev = series(metrics, 'revenue_from_operations');
    const q0 = rev[0];
    if (!q0) return null;
    const qs = Array.from({ length: 9 }, (_, n) => (n === 0 ? q0 : quartersBack(rev, q0, n)));
    if (qs.some((q) => !q || q.value <= 0)) return null;
    const yoy = (n: number) => qs[n]!.value / qs[n + 4]!.value - 1;
    const g0 = yoy(0);
    const trailing = [1, 2, 3, 4].map(yoy).reduce((a, b) => a + b, 0) / 4;
    const shift = g0 - trailing;
    if (Math.abs(shift) < this.cfg.accel_pp) return null;
    const periodEnd = ymd(q0.periodEnd);
    const text = `Revenue ${pct(g0)} YoY in the quarter to ${periodEnd}, vs a trailing-4Q average of ${pct(trailing)} YoY (${(shift * 100).toFixed(1)} pp; XBRL; base ${AS_FILED})`;
    return signal(this.id, Math.abs(shift) >= 2 * this.cfg.accel_pp, text, { periodEnd, growth: g0, trailingAvg: trailing, shift, base: AS_FILED });
  }
}
