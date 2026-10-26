import type { PrismaClient } from '@ce/db';
import type { BatchItem, BatchRepo, ItemOutcome, OpenBatch } from './analyse-batch.ts';

type Db = Pick<PrismaClient, 'llmBatch' | 'llmBatchItem' | '$transaction'>;

/** D81: llm_batch + llm_batch_item. */
export class PrismaBatchRepo implements BatchRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async open(): Promise<OpenBatch[]> {
    const rows = await this.db.llmBatch.findMany({ where: { collectedAt: null }, include: { items: { orderBy: { id: 'asc' } } }, orderBy: { submittedAt: 'asc' } });
    return rows.map((b) => ({
      id: b.id,
      submittedAt: b.submittedAt,
      reserveInr: Number(b.reserveInr),
      items: b.items.map((i): BatchItem => ({ customId: i.customId, documentId: i.documentId, docSha256: i.docSha256, promptId: i.promptId, promptVersion: i.promptVersion, model: i.model, scope: i.scope, layer: i.layer, reserveInr: Number(i.reserveInr) })),
    }));
  }

  async save(b: OpenBatch): Promise<void> {
    await this.db.llmBatch.create({ data: { id: b.id, submittedAt: b.submittedAt, reserveInr: b.reserveInr, items: { create: b.items.map((i) => ({ ...i })) } } });
  }

  async close(id: string, outcomes: Map<string, ItemOutcome>): Promise<void> {
    await this.db.$transaction([
      ...[...outcomes].map(([customId, o]) => this.db.llmBatchItem.update({ where: { batchId_customId: { batchId: id, customId } }, data: { status: o.status, error: o.status === 'failed' ? o.error : null } })),
      this.db.llmBatch.update({ where: { id }, data: { collectedAt: new Date() } }),
    ]);
  }
}
