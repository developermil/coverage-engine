import type { PrismaClient } from '@ce/db';
import type { DedupeDoc, DedupeRepo } from './dedupe.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'document' | 'jobRun' | '$transaction'>;

export class PrismaDedupeRepo extends PrismaJobLog implements DedupeRepo {
  private readonly store: Db;

  constructor(db: Db) {
    super(db);
    this.store = db;
  }

  async listForDedupe(): Promise<DedupeDoc[]> {
    const rows = await this.store.document.findMany({
      select: { id: true, stockId: true, source: true, docType: true, filedAt: true, sha256: true, status: true, dupOfId: true, linkOfId: true, extraction: { select: { textRef: true } } },
      orderBy: { id: 'asc' },
    });
    return rows.map(({ extraction, ...d }) => ({ ...d, textRef: extraction?.textRef ?? null }));
  }

  async setDupOf(changes: { id: number; dupOfId: number | null }[]): Promise<void> {
    await this.store.$transaction(changes.map((c) => this.store.document.update({ where: { id: c.id }, data: { dupOfId: c.dupOfId } })));
  }
}
