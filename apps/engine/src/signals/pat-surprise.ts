import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import type { MetricRow } from '../metrics/repo.ts';

const SignalsConfig = z.object({
  pat_surprise: z.object({ up: z.number().positive(), down: z.number().negative() }),
});
export type SignalsConfig = z.infer<typeof SignalsConfig>;

const DEFAULT_PATH = new URL('../../../../config/signals.yaml', import.meta.url);

export function loadSignalsConfig(path: URL | string = DEFAULT_PATH): SignalsConfig {
  const r = SignalsConfig.safeParse(parse(readFileSync(path, 'utf8')));
  if (!r.success) throw new Error(`config/signals.yaml: ${z.prettifyError(r.error)}`);
  return r.data;
}

export interface QuantSignal {
  ruleId: string;
  kind: 'quant';
  severity: number;
  score: number;
  payload: { periodEnd: string; prevPeriodEnd: string; current: number; previous: number; growth: number };
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const DAY = 86_400_000;

/** spec §5 `pat_surprise`: YoY growth of PAT attributable to owners, ≥ up or ≤ down. XBRL values only (D5). */
export class PatSurpriseRule {
  readonly id = 'pat_surprise';
  private readonly cfg: SignalsConfig['pat_surprise'];

  constructor(cfg: SignalsConfig['pat_surprise']) {
    this.cfg = cfg;
  }

  evaluate(_stock: { id: number }, metrics: MetricRow[]): QuantSignal | null {
    const pat = metrics.filter((m) => m.metricName === 'pat_owners' && m.method === 'xbrl').sort((a, b) => b.periodEnd.getTime() - a.periodEnd.getTime());
    const cur = pat[0];
    if (!cur) return null;
    const yearAgo = new Date(cur.periodEnd);
    yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
    const prev = pat.find((m) => Math.abs(m.periodEnd.getTime() - yearAgo.getTime()) <= 3 * DAY);
    if (!prev || prev.value <= 0) return null; // growth on a loss base is not meaningful
    const growth = (cur.value - prev.value) / prev.value;
    if (growth < this.cfg.up && growth > this.cfg.down) return null;
    const severity = growth >= 2 * this.cfg.up || growth <= 2 * this.cfg.down ? 4 : 3;
    return {
      ruleId: this.id,
      kind: 'quant',
      severity,
      score: severity,
      payload: { periodEnd: ymd(cur.periodEnd), prevPeriodEnd: ymd(prev.periodEnd), current: cur.value, previous: prev.value, growth },
    };
  }
}
