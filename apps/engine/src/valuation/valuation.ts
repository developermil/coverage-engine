import type { MetricRepo, MetricRow } from '../metrics/repo.ts';
import type { PriceRepo } from '../prices/repo.ts';

// B-08 (U5): P/E = close / TTM diluted EPS and market cap = close × shares, shares = paid-up equity capital / face value.
// Inputs come from XBRL only (D5); both outputs are method=computed.

export interface Ttm {
  value: number;
  periodEnd: string;
  basis: 'fy' | 'sum4q';
  sourceDocId: number | null;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Month end `n` quarters before the month end `end` (YYYY-MM-DD). */
const quarterBefore = (end: string, n: number) => {
  const d = new Date(`${end}T00:00:00Z`);
  return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3 * n + 1, 0)));
};

/**
 * TTM diluted EPS as of `asOf`, from the latest quarter ended on or before it: the FY figure when that quarter
 * ends a fiscal year (eps_diluted_fy is filed for it), else the sum of the last 4 quarters (all 4 required).
 */
export function ttmEps(rows: MetricRow[], asOf: Date): Ttm | undefined {
  const known = rows.filter((r) => r.periodEnd <= asOf);
  const quarters = new Map(known.filter((r) => r.metricName === 'eps_diluted').map((r) => [ymd(r.periodEnd), r]));
  const latest = [...quarters.keys()].sort().at(-1);
  if (!latest) return undefined;
  const fy = known.find((r) => r.metricName === 'eps_diluted_fy' && ymd(r.periodEnd) === latest);
  if (fy) return { value: fy.value, periodEnd: latest, basis: 'fy', sourceDocId: fy.sourceDocId };
  const last4 = [0, 1, 2, 3].map((n) => quarters.get(quarterBefore(latest, n)));
  if (last4.some((q) => q === undefined)) return undefined;
  return { value: last4.reduce((s, q) => s + q!.value, 0), periodEnd: latest, basis: 'sum4q', sourceDocId: last4[0]!.sourceDocId };
}

/** Shares = paid-up equity capital / face value, from the latest period on or before `asOf` that files both. */
export function sharesOutstanding(rows: MetricRow[], asOf: Date): number | undefined {
  const at = (name: string) => new Map(rows.filter((r) => r.metricName === name && r.periodEnd <= asOf).map((r) => [ymd(r.periodEnd), r.value]));
  const capital = at('paid_up_equity_capital');
  const face = at('face_value');
  const latest = [...capital.keys()].filter((k) => (face.get(k) ?? 0) > 0).sort().at(-1);
  return latest === undefined ? undefined : capital.get(latest)! / face.get(latest)!;
}

export interface ValuationResult {
  /** Stocks with a pe_ttm row written. */
  written: number;
  skipped: { stockId: number; reason: string }[];
}

/** pe_ttm and market_cap rows for `date` (period_end = the price date). Re-running a date replaces them. */
export async function runValuation(opts: { metrics: MetricRepo; prices: PriceRepo; stockIds: number[]; date: Date }): Promise<ValuationResult> {
  const { metrics, prices, date } = opts;
  const out: MetricRow[] = [];
  const skipped: ValuationResult['skipped'] = [];
  for (const stockId of opts.stockIds) {
    const price = await prices.getPrice(stockId, date);
    if (!price) {
      skipped.push({ stockId, reason: `no price on ${ymd(date)}` });
      continue;
    }
    const rows = await metrics.listMetrics(stockId, ['eps_diluted', 'eps_diluted_fy', 'paid_up_equity_capital', 'face_value']);
    const ttm = ttmEps(rows, date);
    if (!ttm) skipped.push({ stockId, reason: 'no TTM EPS' });
    else if (ttm.value <= 0) skipped.push({ stockId, reason: `TTM EPS ${ttm.value} ≤ 0, no P/E` });
    else out.push({ stockId, periodEnd: date, metricName: 'pe_ttm', value: price.close / ttm.value, unit: 'x', sourceDocId: ttm.sourceDocId, method: 'computed' });
    const shares = sharesOutstanding(rows, date);
    if (shares !== undefined) out.push({ stockId, periodEnd: date, metricName: 'market_cap', value: price.close * shares, unit: 'INR', sourceDocId: null, method: 'computed' });
  }
  await metrics.upsertMetrics(out);
  return { written: out.filter((r) => r.metricName === 'pe_ttm').length, skipped };
}
