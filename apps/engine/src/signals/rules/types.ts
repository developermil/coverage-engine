import type { MetricRow } from '../../metrics/repo.ts';

/** A quant signal (spec §5); `payload.periodEnd` is the quarter end, balance-sheet date or price date it is about. */
export interface QuantSignal {
  ruleId: string;
  kind: 'quant';
  severity: number;
  score: number;
  text: string;
  payload: { periodEnd: string } & Record<string, unknown>;
}

export interface QuantRule {
  readonly id: string;
  /** null when it does not fire, including when the history it needs is missing (never fires on a guess). */
  evaluate(stock: { id: number }, metrics: MetricRow[]): QuantSignal | null;
}
