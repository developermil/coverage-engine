import type { PrismaClient } from '@ce/db';
import type { AnalysisKey, AnalysisRepo, AnalysisRow } from './analyse.ts';

export class PrismaAnalysisRepo implements AnalysisRepo {
  private readonly db: Pick<PrismaClient, 'analysis'>;

  constructor(db: Pick<PrismaClient, 'analysis'>) {
    this.db = db;
  }

  async find(key: AnalysisKey) {
    return this.db.analysis.findUnique({ where: { docSha256_promptId_promptVersion_model_scope: key }, select: { output: true } });
  }

  async save(row: AnalysisRow) {
    const data = { documentId: row.documentId, output: row.output as object, tokensIn: row.tokensIn, tokensOut: row.tokensOut, costInr: row.costInr, layer: row.layer ?? 'core' };
    const key = { docSha256: row.docSha256, promptId: row.promptId, promptVersion: row.promptVersion, model: row.model, scope: row.scope };
    await this.db.analysis.upsert({ where: { docSha256_promptId_promptVersion_model_scope: key }, create: { ...key, ...data }, update: data });
  }
}
