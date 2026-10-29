import type { PrismaClient } from '@ce/db';
import { type LinkFetchRepo, type LinkLetterDoc, type LinkStatus, NO_PDF_URL } from './link-fetch.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'document' | 'jobRun'>;

export class PrismaLinkFetchRepo extends PrismaJobLog implements LinkFetchRepo {
  private readonly docs: Db['document'];

  constructor(db: Db) {
    super(db);
    this.docs = db.document;
  }

  async listLinkPending(): Promise<LinkLetterDoc[]> {
    const rows = await this.docs.findMany({
      where: {
        docType: 'TRANSCRIPT',
        source: { in: ['bse', 'nse'] }, // D23 + D79: the exchanges' letters (BSE and NSE)
        status: { in: ['extracted', 'analysed'] },
        extraction: { needsOcr: false },
        OR: [{ linkStatus: null }, { linkStatus: 'failed' }, { linkStatus: 'link_only', linkError: { startsWith: `${NO_PDF_URL}:` } }], // D106
      },
      orderBy: { id: 'asc' },
      select: { id: true, stockId: true, source: true, sourceId: true, filedAt: true, blobPath: true, extraction: { select: { textRef: true } } },
    });
    return rows.map(({ extraction, blobPath, ...d }) => ({ ...d, blobPath: blobPath!, textRef: extraction!.textRef }));
  }
  async markLink(id: number, status: LinkStatus, error: string | null): Promise<void> {
    await this.docs.update({ where: { id }, data: { linkStatus: status, linkError: error } });
  }
  async addLinked(letter: LinkLetterDoc, d: { url: string; sha256: string; blobPath: string }): Promise<void> {
    const sourceId = `${letter.source}:${letter.sourceId}`;
    const row = { url: d.url, sha256: d.sha256, blobPath: d.blobPath, status: 'fetched' as const, error: null, linkOfId: letter.id };
    await this.docs.upsert({
      where: { source_sourceId: { source: 'link', sourceId } },
      create: { stockId: letter.stockId, source: 'link', sourceId, docType: 'TRANSCRIPT', filedAt: letter.filedAt, ...row },
      update: row,
    });
  }
}
