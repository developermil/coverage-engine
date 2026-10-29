import type { PrismaClient } from '@ce/db';
import { ocrWaiting } from '../analyse/ocr-wait.ts';
import type { BlobStore } from '../blob/types.ts';
import type { DoctorData, DoctorRepo } from './doctor.ts';

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** DoctorRepo on Postgres: reads the projections `ce doctor` checks. */
export class PrismaDoctorRepo implements DoctorRepo {
  private readonly db: PrismaClient;
  private readonly blobs: BlobStore;

  constructor(db: PrismaClient, blobs: BlobStore) {
    this.db = db;
    this.blobs = blobs;
  }

  async load(): Promise<DoctorData> {
    const [documents, analyses, signals, metrics, spend, digests] = await Promise.all([
      this.db.document.findMany({ select: { id: true, docType: true, status: true, discoveredAt: true, dupOfId: true, linkStatus: true, filedAt: true, extraction: { select: { needsOcr: true, ocrUsed: true } } } }),
      this.db.analysis.findMany({ select: { id: true, docSha256: true, promptId: true, promptVersion: true, model: true, scope: true } }),
      this.db.signal.findMany({ select: { id: true, stockId: true, kind: true, severity: true, payload: true, evidence: true } }),
      this.db.metric.findMany({ select: { stockId: true, periodEnd: true, method: true } }),
      this.db.llmSpendDaily.findMany(),
      this.db.digest.findMany({ select: { forDate: true, sentEmailAt: true } }),
    ]);
    return {
      documents: documents.map(({ extraction, filedAt, ...d }) => ({ ...d, needsOcr: extraction?.needsOcr ?? false, ocrWaiting: ocrWaiting({ ocrUsed: extraction?.ocrUsed ?? false, filedAt }, new Date()) })),
      analyses,
      signals,
      metrics,
      spend: spend.map((s) => ({ date: ymd(s.date), costInr: Number(s.costInr), capInr: s.capInr === null ? null : Number(s.capInr) })),
      digests: digests.map((g) => ({ forDate: ymd(g.forDate), sentEmailAt: g.sentEmailAt })),
    };
  }

  async textByPage(docId: number): Promise<string[] | null> {
    const e = await this.db.extraction.findUnique({ where: { documentId: docId } });
    return e ? (JSON.parse(Buffer.from(await this.blobs.get(e.textRef)).toString('utf8')) as string[]) : null;
  }
}
