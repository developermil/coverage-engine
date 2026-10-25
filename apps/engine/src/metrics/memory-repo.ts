import type { MetricRepo, MetricRow, StoredMetricName } from './repo.ts';

const key = (r: MetricRow) => `${r.stockId}|${r.periodEnd.toISOString()}|${r.metricName}`;

/** In-memory MetricRepo for tests. */
export class MemoryMetricRepo implements MetricRepo {
  readonly rows: MetricRow[] = [];

  async upsertMetrics(rows: MetricRow[]): Promise<void> {
    for (const row of rows) {
      const i = this.rows.findIndex((r) => key(r) === key(row));
      if (i === -1) this.rows.push({ ...row });
      else this.rows[i] = { ...row };
    }
  }

  async listMetrics(stockId: number, names: StoredMetricName[]): Promise<MetricRow[]> {
    return this.rows.filter((r) => r.stockId === stockId && names.includes(r.metricName)).map((r) => ({ ...r }));
  }

  async hasXbrl(stockId: number, periodEnd: Date): Promise<boolean> {
    return this.rows.some((r) => r.stockId === stockId && r.method === 'xbrl' && r.periodEnd.getTime() === periodEnd.getTime());
  }
}
