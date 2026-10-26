import type { PrismaClient } from '@ce/db';
import type { ScenarioKey, ScenarioRepo } from './scenario.ts';

export class PrismaScenarioRepo implements ScenarioRepo {
  private readonly db: Pick<PrismaClient, 'scenario'>;

  constructor(db: Pick<PrismaClient, 'scenario'>) {
    this.db = db;
  }

  async find(key: ScenarioKey) {
    return this.db.scenario.findUnique({ where: { stock_signalIds_promptId_promptVersion_model: key }, select: { output: true } });
  }

  async save(row: ScenarioKey & { output: unknown; tokensIn: number; tokensOut: number; costInr: number }) {
    const { stock, signalIds, promptId, promptVersion, model } = row;
    const key = { stock, signalIds, promptId, promptVersion, model };
    const data = { output: row.output as object, tokensIn: row.tokensIn, tokensOut: row.tokensOut, costInr: row.costInr };
    await this.db.scenario.upsert({ where: { stock_signalIds_promptId_promptVersion_model: key }, create: { ...key, ...data }, update: data });
  }
}
