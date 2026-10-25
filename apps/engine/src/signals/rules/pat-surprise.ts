import type { MetricRow } from '../../metrics/repo.ts';
import { AS_FILED, monthsBefore, near, pct, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

/** spec §5 `pat_surprise`: YoY growth of PAT attributable to owners, ≥ up or ≤ down. XBRL values only (D5). */
export class PatSurpriseRule implements QuantRule {
  readonly id = 'pat_surprise';
  private readonly cfg: { up: number; down: number };

  constructor(cfg: { up: number; down: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const pat = series(metrics, 'pat_owners', ['xbrl']);
    const cur = pat[0];
    const prev = cur && near(pat, monthsBefore(cur.periodEnd, 12));
    if (!cur || !prev || prev.value <= 0) return null; // growth on a loss base is not meaningful
    const growth = (cur.value - prev.value) / prev.value;
    if (growth < this.cfg.up && growth > this.cfg.down) return null;
    const p = { periodEnd: ymd(cur.periodEnd), prevPeriodEnd: ymd(prev.periodEnd), current: cur.value, previous: prev.value, growth, base: AS_FILED };
    const text = `PAT (owners) ${pct(growth)} YoY: ₹${(cur.value / 1e7).toFixed(0)} cr in the quarter to ${p.periodEnd} vs ₹${(prev.value / 1e7).toFixed(0)} cr to ${p.prevPeriodEnd} (XBRL; base ${AS_FILED})`;
    return signal(this.id, growth >= 2 * this.cfg.up || growth <= 2 * this.cfg.down, text, p);
  }
}
