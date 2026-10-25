import type { MetricRow } from '../../metrics/repo.ts';
import { AS_FILED, pct, quartersBack, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

/**
 * D45 `nii_shift` (BFSI): net interest income's YoY growth this quarter differs from last quarter's YoY growth by ≥ `shift_pp`.
 * Needs 6 quarters (q, q−1, q−4, q−5). Reads metric `nii` (XBRL or computed); nothing writes it yet (the B-07 parser skips
 * bank/NBFC/insurer XBRL), so it stays silent until that ingest exists.
 */
export class NiiShiftRule implements QuantRule {
  readonly id = 'nii_shift';
  private readonly cfg: { shift_pp: number };

  constructor(cfg: { shift_pp: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const nii = series(metrics, 'nii');
    const q0 = nii[0];
    if (!q0) return null;
    const [q1, q4, q5] = [1, 4, 5].map((n) => quartersBack(nii, q0, n));
    if (!q1 || !q4 || !q5 || q4.value <= 0 || q5.value <= 0) return null;
    const g0 = q0.value / q4.value - 1;
    const g1 = q1.value / q5.value - 1;
    const shift = g0 - g1;
    if (Math.abs(shift) < this.cfg.shift_pp) return null;
    const periodEnd = ymd(q0.periodEnd);
    const text = `NII ${pct(g0)} YoY in the quarter to ${periodEnd}, vs ${pct(g1)} YoY a quarter earlier (${(shift * 100).toFixed(1)} pp; base ${AS_FILED})`;
    return signal(this.id, Math.abs(shift) >= 2 * this.cfg.shift_pp, text, { periodEnd, growth: g0, prevGrowth: g1, shift, base: AS_FILED });
  }
}
