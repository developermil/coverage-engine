import type { MetricName } from '../xbrl/parse.ts';

/**
 * XBRL metrics plus the B-08 daily valuation series (period_end = the price date). D68: `cfo_ytd` (cash from operations, year
 * to date as filed at Sep/Mar) and `promoter_pct` / `promoter_pledged_pct` (fractions, shareholding pattern) are read by
 * B-13 rules but not ingested yet.
 */
export type StoredMetricName = MetricName | 'pe_ttm' | 'market_cap' | 'cfo_ytd' | 'promoter_pct' | 'promoter_pledged_pct';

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
  /** True when the stock has any method-xbrl row for this period end (B-07b: that quarter's XBRL is already ingested). */
  hasXbrl(stockId: number, periodEnd: Date): Promise<boolean>;
}
