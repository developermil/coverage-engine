import type { PrismaClient } from '@ce/db';
import { type FetchDoc, type FetchRepo, notFetched } from './fetch.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'document' | 'jobRun'>;

export class PrismaFetchRepo extends PrismaJobLog implements FetchRepo {
  private readonly docs: Db['document'];

  constructor(db: Db) {
    super(db);
    this.docs = db.document;
  }

  async listToFetch({ first, includeLinked, ids, includeOther }: { first?: number; includeLinked?: boolean; ids?: number[]; includeOther?: boolean }): Promise<FetchDoc[]> {
    const select = { id: true, stockId: true, source: true, sourceId: true, docType: true, url: true, filedAt: true, status: true } as const;
    const rows = await this.docs.findMany({
      where: {
        docType: { notIn: [...notFetched({ ids, includeOther })] },
        ...(ids ? { id: { in: ids } } : includeLinked ? {} : { dupOfId: null }),
        ...(first === undefined ? { status: 'discovered' } : {}),
      },
      orderBy: { id: 'asc' },
      take: first,
      select,
    });
    return rows
      .filter((r) => r.status === 'discovered')
      .map(({ id, stockId, source, sourceId, docType, url, filedAt }) => ({ id, stockId, source, sourceId, docType, url, filedAt }));
  }
  async markFetched(id: number, blob: { sha256: string; blobPath: string }): Promise<void> {
    await this.docs.update({ where: { id }, data: { sha256: blob.sha256, blobPath: blob.blobPath, status: 'fetched', error: null } });
  }
  async markFailed(id: number, error: string): Promise<void> {
    await this.docs.update({ where: { id }, data: { status: 'failed', error } });
  }
}
