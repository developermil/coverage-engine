import type { PrismaClient } from '@ce/db';
import type { MetricRepo, MetricRow } from './repo.ts';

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
}
