import type { MetricRow, StoredMetricName } from '../../metrics/repo.ts';
import type { QuantSignal } from './types.ts';

const DAY = 86_400_000;

/** D5: rules read only XBRL values and values computed from them, never LLM-sourced ones. Newest first. */
export function series(metrics: MetricRow[], name: StoredMetricName, methods: MetricRow['method'][] = ['xbrl', 'computed']): MetricRow[] {
  return metrics.filter((m) => m.metricName === name && methods.includes(m.method)).sort((a, b) => b.periodEnd.getTime() - a.periodEnd.getTime());
}

/** `months` calendar months before `d`; a month end stays a month end (30 Sep − 6 = 31 Mar). */
export function monthsBefore(d: Date, months: number): Date {
  const monthEnd = d.getUTCDate() === new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return monthEnd
    ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1 - months, 0))
    : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, d.getUTCDate()));
}

/** The row of `rows` dated within 3 days of `d`. */
export const near = (rows: MetricRow[], d: Date) => rows.find((m) => Math.abs(m.periodEnd.getTime() - d.getTime()) <= 3 * DAY);

/** The row `back` quarters before `row`, from the same series. */
export const quartersBack = (rows: MetricRow[], row: MetricRow, back: number) => near(rows, monthsBefore(row.periodEnd, 3 * back));

export const ymd = (d: Date) => d.toISOString().slice(0, 10);
export const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)} %`;
export const bps = (x: number) => `${x >= 0 ? '+' : ''}${Math.round(x * 10_000)} bps`;

/**
 * D45: results XBRL carries only the current quarter (0 of 12 fixtures have a prior-year quarter context), so a YoY base is the
 * figure filed a year ago; a restatement in the current filing is not seen. Every YoY payload says so.
 */
export const AS_FILED = 'as filed a year ago (not restated)';

/** Severity 3 past the threshold, 4 past twice the threshold (5 is left to qual flags). */
export function signal(ruleId: string, strong: boolean, text: string, payload: QuantSignal['payload']): QuantSignal {
  const severity = strong ? 4 : 3;
  return { ruleId, kind: 'quant', severity, score: severity, text, payload };
}
