import type { MetricRow } from '../../metrics/repo.ts';
import { monthsBefore, near, quartersBack, series, signal, ymd } from './common.ts';
import type { QuantRule, QuantSignal } from './types.ts';

interface Half {
  end: Date;
  cfo: number;
  pat: number;
}

/**
 * spec §5 `cfo_divergence`: CFO / PAT < `ratio` in each of the last `halves` half-years. Results XBRL files the cash-flow
 * statement year to date at Sep (H1) and Mar (full year), so `cfo_ytd` is read as filed and the second half is computed
 * (Mar YTD − Sep YTD); PAT per half = the two quarters' `pat_owners`. Assumes a March fiscal year: a CFO row at another
 * month end gives no signal. A half with PAT ≤ 0 gives no signal (the ratio means nothing). D68: `cfo_ytd` is not
 * ingested yet, so silent in production until the cash-flow lines are parsed.
 */
export class CfoDivergenceRule implements QuantRule {
  readonly id = 'cfo_divergence';
  private readonly cfg: { ratio: number; halves: number };

  constructor(cfg: { ratio: number; halves: number }) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const cfo = series(metrics, 'cfo_ytd');
    const pat = series(metrics, 'pat_owners', ['xbrl']);
    const half = (end: Date): Half | undefined => {
      const month = end.getUTCMonth() + 1;
      const ytd = near(cfo, end);
      if (!ytd || (month !== 3 && month !== 9)) return undefined;
      const h1 = month === 3 ? near(cfo, monthsBefore(end, 6)) : undefined;
      if (month === 3 && !h1) return undefined;
      const q0 = near(pat, end);
      const q1 = q0 && quartersBack(pat, q0, 1);
      if (!q0 || !q1) return undefined;
      return { end, cfo: ytd.value - (h1?.value ?? 0), pat: q0.value + q1.value };
    };
    const latest = cfo[0];
    if (!latest) return null;
    const halves: Half[] = [];
    for (let i = 0, end = latest.periodEnd; i < this.cfg.halves; i++, end = monthsBefore(end, 6)) {
      const h = half(end);
      if (!h || h.pat <= 0) return null;
      halves.push(h);
    }
    const ratios = halves.map((h) => h.cfo / h.pat);
    if (!ratios.every((r) => r < this.cfg.ratio)) return null;
    const periodEnd = ymd(latest.periodEnd);
    const text = `CFO/PAT below ${this.cfg.ratio} for ${halves.length} halves in a row: ${halves.map((h, i) => `${ratios[i]!.toFixed(2)} (half to ${ymd(h.end)})`).join(', ')} (XBRL; second half = Mar YTD − Sep YTD)`;
    return signal(this.id, ratios.every((r) => r < this.cfg.ratio / 2), text, {
      periodEnd, halves: halves.map((h, i) => ({ end: ymd(h.end), cfo: h.cfo, pat: h.pat, ratio: ratios[i]! })),
    });
  }
}
