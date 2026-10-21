import type { MetricName } from '../xbrl/parse.ts';

/** One `metric` row (§3); UNIQUE(stock_id, period_end, metric_name). */
export interface MetricRow {
  stockId: number;
  periodEnd: Date;
  metricName: MetricName;
  value: number;
  unit: string;
  sourceDocId: number | null;
  method: 'xbrl' | 'llm' | 'computed';
}

export interface MetricRepo {
  /** Insert or replace on (stockId, periodEnd, metricName). */
  upsertMetrics(rows: MetricRow[]): Promise<void>;
}
