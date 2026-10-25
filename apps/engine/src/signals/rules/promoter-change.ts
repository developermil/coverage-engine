import type { MetricRow } from '../../metrics/repo.ts';
import { quartersBack, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

const pp = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)} pp`;

/**
 * spec §5 `promoter_change`: promoter holding moves ≥ `holding_pp` QoQ, or any new pledge (the pledged share of promoter
 * holding rises QoQ). Reads `promoter_pct` / `promoter_pledged_pct` (fractions, shareholding-pattern XBRL); needs two
 * quarters of the same series. D68: not ingested yet, so silent in production until a shareholding parser lands.
 */
export class PromoterChangeRule implements QuantRule {
  readonly id = 'promoter_change';
  private readonly cfg: { holding_pp: number };

  constructor(cfg: { holding_pp: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const qoq = (name: 'promoter_pct' | 'promoter_pledged_pct') => {
      const rows = series(metrics, name);
      const cur = rows[0];
      const prev = cur && quartersBack(rows, cur, 1);
      return cur && prev ? { cur, prev, delta: cur.value - prev.value } : undefined;
    };
    const holding = qoq('promoter_pct');
    const pledge = qoq('promoter_pledged_pct');
    const moved = holding !== undefined && Math.abs(holding.delta) >= this.cfg.holding_pp;
    const newPledge = pledge !== undefined && pledge.delta > 0;
    if (!moved && !newPledge) return null;
    const periodEnd = ymd((moved ? holding : pledge)!.cur.periodEnd);
    const parts = [
      moved ? `promoter holding ${(holding!.prev.value * 100).toFixed(2)} % → ${(holding!.cur.value * 100).toFixed(2)} % (${pp(holding!.delta)} QoQ)` : '',
      newPledge ? `pledged share of promoter holding ${(pledge!.prev.value * 100).toFixed(2)} % → ${(pledge!.cur.value * 100).toFixed(2)} % (new pledge)` : '',
    ].filter(Boolean);
    return signal(this.id, moved && Math.abs(holding!.delta) >= 2 * this.cfg.holding_pp, `${parts.join('; ')} in the quarter to ${periodEnd} (XBRL)`, {
      periodEnd, holding: holding?.cur.value ?? null, holdingDelta: holding?.delta ?? null, pledged: pledge?.cur.value ?? null, pledgedDelta: pledge?.delta ?? null, newPledge,
    });
  }
}
