import type { MetricRow } from '../../metrics/repo.ts';
import { series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

const DAY = 86_400_000;

/**
 * spec §5 `pe_rerating`: P/E (TTM, computed daily from price + XBRL EPS, B-08) moves ≥ `sigma` σ from its own `years`-year mean,
 * or crosses its own `years`-year median. D45: it fires on the day it happens, not on every day after. Needs `years` of history
 * and `min_points` points before the latest one, else null. Loss-making days (P/E ≤ 0) are left out.
 */
export class PeReratingRule implements QuantRule {
  readonly id = 'pe_rerating';
  private readonly cfg: { sigma: number; years: number; min_points: number };

  constructor(cfg: { sigma: number; years: number; min_points: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const all = series(metrics, 'pe_ttm');
    const [cur, prev] = all;
    if (!cur || !prev || cur.value <= 0 || prev.value <= 0) return null;
    const from = cur.periodEnd.getTime() - this.cfg.years * 365.25 * DAY;
    const past = all.slice(1).filter((m) => m.periodEnd.getTime() >= from);
    const window = past.filter((m) => m.value > 0).map((m) => m.value);
    if (window.length < this.cfg.min_points || past.at(-1)!.periodEnd.getTime() > from + 30 * DAY) return null;
    const mean = window.reduce((a, b) => a + b, 0) / window.length;
    const sd = Math.sqrt(window.reduce((a, b) => a + (b - mean) ** 2, 0) / window.length);
    const sorted = [...window].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    const z = (v: number) => (sd > 0 ? (v - mean) / sd : 0);
    const entered = Math.abs(z(cur.value)) >= this.cfg.sigma && Math.abs(z(prev.value)) < this.cfg.sigma;
    const crossed = (prev.value < median && cur.value > median) || (prev.value > median && cur.value < median);
    if (!entered && !crossed) return null;
    const periodEnd = ymd(cur.periodEnd);
    const zc = z(cur.value);
    const what = entered ? `${zc >= 0 ? '+' : ''}${zc.toFixed(1)} σ from its ${this.cfg.years}-yr mean ${mean.toFixed(1)}` : `across its ${this.cfg.years}-yr median ${median.toFixed(1)}`;
    const text = `P/E (TTM) ${prev.value.toFixed(1)} → ${cur.value.toFixed(1)} on ${periodEnd}, ${what} (price + XBRL EPS)`;
    return signal(this.id, Math.abs(zc) >= 2 * this.cfg.sigma, text, { periodEnd, pe: cur.value, prevPe: prev.value, mean, sd, median, z: zc, entered, crossed });
  }
}
