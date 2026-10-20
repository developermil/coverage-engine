import type { PrismaClient } from '@ce/db';
import type { FilingRef } from '../sources/types.ts';
import type { DiscoverRepo, JobRunResult } from './discover.ts';

type Db = Pick<PrismaClient, 'document' | 'jobRun'>;

export class PrismaDiscoverRepo implements DiscoverRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async insertDiscovered(refs: FilingRef[]): Promise<number> {
    if (refs.length === 0) return 0;
    const { count } = await this.db.document.createMany({
      data: refs.map((r) => ({ stockId: r.stockId, source: r.source, sourceId: r.sourceId, docType: r.docType, url: r.url, filedAt: r.filedAt })),
      skipDuplicates: true, // @@unique([source, sourceId])
    });
    return count;
  }
  async startJob(stage: string): Promise<number> {
    return (await this.db.jobRun.create({ data: { stage } })).id;
  }
  async finishJob(id: number, r: JobRunResult): Promise<void> {
    await this.db.jobRun.update({ where: { id }, data: { endedAt: new Date(), ok: r.ok, nIn: r.nIn, nOut: r.nOut, error: r.error } });
  }
}
