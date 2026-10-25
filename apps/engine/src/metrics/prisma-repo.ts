import type { PrismaClient } from '@ce/db';
import type { MetricRepo, MetricRow, StoredMetricName } from './repo.ts';

type Db = Pick<PrismaClient, 'metric' | '$transaction'>;

export class PrismaMetricRepo implements MetricRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async upsertMetrics(rows: MetricRow[]): Promise<void> {
    await this.db.$transaction(
      rows.map(({ stockId, periodEnd, metricName, ...rest }) => {
        const data = { ...rest, value: String(rest.value) };
        return this.db.metric.upsert({
          where: { stockId_periodEnd_metricName: { stockId, periodEnd, metricName } },
          create: { stockId, periodEnd, metricName, ...data },
          update: data,
        });
      }),
    );
  }

  async hasXbrl(stockId: number, periodEnd: Date): Promise<boolean> {
    return (await this.db.metric.count({ where: { stockId, periodEnd, method: 'xbrl' } })) > 0;
  }

  async listMetrics(stockId: number, names: StoredMetricName[]): Promise<MetricRow[]> {
    const rows = await this.db.metric.findMany({ where: { stockId, metricName: { in: names } } });
    return rows.map((r) => ({
      stockId: r.stockId,
      periodEnd: r.periodEnd,
      metricName: r.metricName as StoredMetricName,
      value: Number(r.value),
      unit: r.unit,
      sourceDocId: r.sourceDocId,
      method: r.method,
    }));
  }
}
