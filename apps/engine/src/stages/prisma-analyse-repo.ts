import type { PrismaClient } from '@ce/db';
import type { BlobStore } from '../blob/types.ts';
import { notOcrWaiting } from '../analyse/ocr-wait.ts';
import type { DocType } from '../sources/types.ts';
import type { AnalyseDoc, AnalyseStageRepo } from './analyse.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'jobRun' | 'document' | 'metric'>;
const DAY = 86_400_000;
/** SEBI LODR: quarterly results within 45 days, Q4 within 60; so the quarter the filing reports ended ≤ 60 days before it. */
const REPORTED_WITHIN_DAYS = 60;

export class PrismaAnalyseStageRepo extends PrismaJobLog implements AnalyseStageRepo {
  protected declare readonly db: Db;
  private readonly blobs: BlobStore;
  private readonly meta = new Map<number, { stockId: number; filedAt: Date; textRef: string }>();

  constructor(db: Db, blobs: BlobStore) {
    super(db);
    this.blobs = blobs;
  }

  async listToAnalyse(docTypes: DocType[]): Promise<AnalyseDoc[]> {
    const rows = await this.db.document.findMany({
      where: { status: { in: ['extracted', 'analysed'] }, sha256: { not: null }, docType: { in: docTypes }, extraction: { needsOcr: false }, dupOfId: null, ...notOcrWaiting(new Date()), // D91; D112
        // B-11b: a link letter whose transcript was fetched is not analysed; its transcript is (D23)
        OR: [{ linkStatus: null }, { linkStatus: { not: 'fetched' } }] },
      include: { stock: true, extraction: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((d) => {
      this.meta.set(d.id, { stockId: d.stockId, filedAt: d.filedAt, textRef: d.extraction!.textRef });
      return { id: d.id, stockId: d.stockId, sha256: d.sha256!, docType: d.docType, stock: { name: d.stock.name, nseSymbol: d.stock.nseSymbol }, sector: d.stock.sector, filedAt: d.filedAt, pageCount: d.pages };
    });
  }

  async textByPage(doc: AnalyseDoc): Promise<string[]> {
    return JSON.parse(Buffer.from(await this.blobs.get(this.meta.get(doc.id)!.textRef)).toString('utf8')) as string[];
  }

  /** XBRL metrics of the latest quarter that ended before the one this filing reports. */
  async prevMetrics(doc: AnalyseDoc): Promise<Record<string, unknown>> {
    const { stockId, filedAt } = this.meta.get(doc.id)!;
    const before = new Date(filedAt.getTime() - (REPORTED_WITHIN_DAYS + 1) * DAY);
    const last = await this.db.metric.findFirst({ where: { stockId, method: 'xbrl', periodEnd: { lt: before } }, orderBy: { periodEnd: 'desc' } });
    if (!last) return {};
    const rows = await this.db.metric.findMany({ where: { stockId, method: 'xbrl', periodEnd: last.periodEnd } });
    return { period_end: last.periodEnd.toISOString().slice(0, 10), ...Object.fromEntries(rows.map((m) => [m.metricName, Number(m.value)])) };
  }

  async markAnalysed(sha256: string): Promise<void> {
    await this.db.document.updateMany({ where: { sha256 }, data: { status: 'analysed', error: null } });
  }

  async markFailed(sha256: string, error: string): Promise<void> {
    await this.db.document.updateMany({ where: { sha256 }, data: { status: 'failed', error } });
  }
}
