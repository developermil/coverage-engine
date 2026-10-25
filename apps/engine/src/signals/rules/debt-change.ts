import type { MetricRow } from '../../metrics/repo.ts';
import { monthsBefore, near, pct, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

/**
 * spec §5 `debt_change`: borrowings change ≥ `half_on_half` between the last two balance sheets (Sep/Mar, six months apart),
 * or debt/equity crosses `de_cross`. D45: gross borrowings (current + non-current, XBRL), not net debt, because no cash line
 * is read from results XBRL yet; equity = equity attributable to owners.
 */
export class DebtChangeRule implements QuantRule {
  readonly id = 'debt_change';
  private readonly cfg: { half_on_half: number; de_cross: number };

  constructor(cfg: { half_on_half: number; de_cross: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const debt = series(metrics, 'total_borrowings');
    const equity = series(metrics, 'equity_owners');
    const cur = debt[0];
    const prev = cur && near(debt, monthsBefore(cur.periodEnd, 6));
    if (!cur || !prev) return null;
    const de = (d: MetricRow) => {
      const e = near(equity, d.periodEnd);
      return e && e.value > 0 ? d.value / e.value : undefined;
    };
    const [de0, de1] = [de(cur), de(prev)];
    const crossed = de0 !== undefined && de1 !== undefined && de1 < this.cfg.de_cross !== de0 < this.cfg.de_cross;
    const change = prev.value > 0 ? (cur.value - prev.value) / prev.value : undefined;
    if (!crossed && !(change !== undefined && Math.abs(change) >= this.cfg.half_on_half)) return null;
    const periodEnd = ymd(cur.periodEnd);
    const parts = [
      change !== undefined ? `borrowings ${pct(change)} half on half (₹${(prev.value / 1e7).toFixed(0)} cr → ₹${(cur.value / 1e7).toFixed(0)} cr)` : '',
      crossed ? `debt/equity ${de1!.toFixed(2)} → ${de0!.toFixed(2)}, across ${this.cfg.de_cross}` : '',
    ].filter(Boolean);
    const strong = crossed || (change !== undefined && Math.abs(change) >= 2 * this.cfg.half_on_half);
    return signal(this.id, strong, `${parts.join('; ')} at ${periodEnd} (XBRL)`, {
      periodEnd, prevPeriodEnd: ymd(prev.periodEnd), current: cur.value, previous: prev.value, change: change ?? null, de: de0 ?? null, prevDe: de1 ?? null, crossed,
    });
  }
}
