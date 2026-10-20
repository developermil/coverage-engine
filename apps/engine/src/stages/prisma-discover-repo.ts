import type { PrismaClient } from '@ce/db';
import type { DocType, FilingRef } from '../sources/types.ts';
import type { DiscoverRepo } from './discover.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'document' | 'jobRun'>;

export class PrismaDiscoverRepo extends PrismaJobLog implements DiscoverRepo {
  private readonly docs: Db['document'];

  constructor(db: Db) {
    super(db);
    this.docs = db.document;
  }

  async upsertDiscovered(refs: FilingRef[]): Promise<{ inserted: number; reclassified: number }> {
    if (refs.length === 0) return { inserted: 0, reclassified: 0 };
    const { count: inserted } = await this.docs.createMany({
      data: refs.map((r) => ({ stockId: r.stockId, source: r.source, sourceId: r.sourceId, docType: r.docType, url: r.url, filedAt: r.filedAt })),
      skipDuplicates: true, // @@unique([source, sourceId])
    });
    // One update per (source, doc_type): rows still `discovered` whose stored doc_type differs.
    const groups = new Map<string, { source: string; docType: DocType; ids: string[] }>();
    for (const r of refs) {
      const key = `${r.source}|${r.docType}`;
      (groups.get(key) ?? groups.set(key, { source: r.source, docType: r.docType, ids: [] }).get(key)!).ids.push(r.sourceId);
    }
    let reclassified = 0;
    for (const g of groups.values()) {
      const { count } = await this.docs.updateMany({
        where: { source: g.source, sourceId: { in: g.ids }, status: 'discovered', docType: { not: g.docType } },
        data: { docType: g.docType },
      });
      reclassified += count;
    }
    return { inserted, reclassified };
  }
}
