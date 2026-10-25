import type { MetricRow } from '../../metrics/repo.ts';
import { AS_FILED, bps, quartersBack, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

/** spec §5 `margin_shift`: EBITDA margin moves ≥ `bps` QoQ and ≥ `bps` YoY, the same way. EBITDA is computed from XBRL (B-07). */
export class MarginShiftRule implements QuantRule {
  readonly id = 'margin_shift';
  private readonly cfg: { bps: number };

  constructor(cfg: { bps: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const rev = series(metrics, 'revenue_from_operations');
    const ebitda = series(metrics, 'ebitda');
    const margin = (e: MetricRow | undefined) => {
      const r = e && rev.find((x) => x.periodEnd.getTime() === e.periodEnd.getTime());
      return e && r && r.value > 0 ? e.value / r.value : undefined;
    };
    const cur = ebitda[0];
    if (!cur) return null;
    const [m0, m1, m4] = [margin(cur), margin(quartersBack(ebitda, cur, 1)), margin(quartersBack(ebitda, cur, 4))];
    if (m0 === undefined || m1 === undefined || m4 === undefined) return null;
    const qoq = m0 - m1;
    const yoy = m0 - m4;
    const t = this.cfg.bps / 10_000;
    if (Math.sign(qoq) !== Math.sign(yoy) || Math.abs(qoq) < t || Math.abs(yoy) < t) return null;
    const periodEnd = ymd(cur.periodEnd);
    const text = `EBITDA margin ${(m0 * 100).toFixed(1)} % in the quarter to ${periodEnd}: ${bps(qoq)} QoQ, ${bps(yoy)} YoY (XBRL; YoY base ${AS_FILED})`;
    return signal(this.id, Math.abs(qoq) >= 2 * t && Math.abs(yoy) >= 2 * t, text, { periodEnd, margin: m0, qoq, yoy, base: AS_FILED });
  }
}
