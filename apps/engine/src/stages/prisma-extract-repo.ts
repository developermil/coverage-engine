import type { PrismaClient } from '@ce/db';
import type { ExtractDoc, ExtractedRow, ExtractRepo } from './extract.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'jobRun' | 'document' | 'extraction' | '$transaction'>;

export class PrismaExtractRepo extends PrismaJobLog implements ExtractRepo {
  protected declare readonly db: Db;

  constructor(db: Db) {
    super(db);
  }

  async listToExtract(): Promise<ExtractDoc[]> {
    const rows = await this.db.document.findMany({
      where: { status: 'fetched', sha256: { not: null }, blobPath: { not: null } },
      orderBy: { id: 'asc' },
      select: { id: true, docType: true, sha256: true, blobPath: true },
    });
    return rows.map((d) => ({ id: d.id, docType: d.docType, sha256: d.sha256!, blobPath: d.blobPath! }));
  }

  async markExtracted(id: number, { pages, sections, ...rest }: ExtractedRow): Promise<void> {
    const row = { ...rest, sections: sections ? ({ ...sections } as Record<string, number[]>) : undefined, ocrUsed: false };
    await this.db.$transaction([
      this.db.extraction.upsert({ where: { documentId: id }, create: { documentId: id, ...row }, update: row }),
      this.db.document.update({ where: { id }, data: { pages, status: 'extracted', error: null } }),
    ]);
  }

  async markFailed(id: number, error: string): Promise<void> {
    await this.db.document.update({ where: { id }, data: { status: 'failed', error } });
  }

  async resetFailed(): Promise<number[]> {
    const where = { status: 'failed' as const, extraction: null, sha256: { not: null }, blobPath: { not: null } };
    const ids = (await this.db.document.findMany({ where, select: { id: true }, orderBy: { id: 'asc' } })).map((d) => d.id);
    if (ids.length) await this.db.document.updateMany({ where: { id: { in: ids } }, data: { status: 'fetched' } }); // error kept until the new outcome
    return ids;
  }
}
