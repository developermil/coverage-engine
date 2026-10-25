import type { MetricName } from '../xbrl/parse.ts';

/** XBRL metrics plus the B-08 daily valuation series (period_end = the price date). */
export type StoredMetricName = MetricName | 'pe_ttm' | 'market_cap' | 'nii' | 'gnpa_pct' | 'nnpa_pct'; // nii/gnpa/nnpa: BFSI (D45), not ingested yet

/** One `metric` row (§3); UNIQUE(stock_id, period_end, metric_name). */
export interface MetricRow {
  stockId: number;
  periodEnd: Date;
  metricName: StoredMetricName;
  value: number;
  unit: string;
  sourceDocId: number | null;
  method: 'xbrl' | 'llm' | 'computed';
}

export interface MetricRepo {
  /** Insert or replace on (stockId, periodEnd, metricName). */
  upsertMetrics(rows: MetricRow[]): Promise<void>;
  /** All rows of one stock for these metric names, any period. */
  listMetrics(stockId: number, names: StoredMetricName[]): Promise<MetricRow[]>;
}
