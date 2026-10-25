import type { PrismaClient } from '@ce/db';
import { PrismaJobLog } from './prisma-job-log.ts';
import type { XbrlDoc, XbrlFetchRepo, XbrlStatus } from './xbrl-fetch.ts';

type Db = Pick<PrismaClient, 'document' | 'jobRun'>;

export class PrismaXbrlFetchRepo extends PrismaJobLog implements XbrlFetchRepo {
  private readonly docs: Db['document'];

  constructor(db: Db) {
    super(db);
    this.docs = db.document;
  }

  async listXbrlPending(): Promise<XbrlDoc[]> {
    const rows = await this.docs.findMany({
      where: { docType: 'RESULTS', dupOfId: null, OR: [{ xbrlStatus: null }, { xbrlStatus: 'failed' }] },
      orderBy: { id: 'asc' },
      select: { id: true, stockId: true, url: true, filedAt: true, stock: { select: { nseSymbol: true, bseCode: true, sector: true } } },
    });
    return rows.map(({ stock, ...d }) => ({ ...d, ...stock }));
  }
  async markXbrl(id: number, status: XbrlStatus, error: string | null): Promise<void> {
    await this.docs.update({ where: { id }, data: { xbrlStatus: status, xbrlError: error } });
  }
}
