import { createHash } from 'node:crypto';
import type { PrismaClient } from '@ce/db';
import type { BlobStore } from '../blob/types.ts';
import type { OcrDoc, OcrRepo, OcrStored } from './ocr.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'jobRun' | 'document' | 'extraction'>;

export class PrismaOcrRepo extends PrismaJobLog implements OcrRepo {
  protected declare readonly db: Db;
  private readonly blobs: BlobStore;
  private readonly meta = new Map<number, { blobPath: string; textRef: string }>();

  constructor(db: Db, blobs: BlobStore) {
    super(db);
    this.blobs = blobs;
  }

  async listToOcr(ids?: number[]): Promise<OcrDoc[]> {
    const rows = await this.db.document.findMany({
      where: ids ? { id: { in: ids }, extraction: { isNot: null } } : { blobPath: { not: null }, extraction: { needsOcr: true } },
      include: { stock: true, extraction: true },
      orderBy: [{ filedAt: 'desc' }, { id: 'desc' }],
    });
    return rows.flatMap((d) => {
      if (!d.blobPath || !d.extraction || (!ids && d.extraction.ocr !== null)) return []; // tried once already (D112)
      this.meta.set(d.id, { blobPath: d.blobPath, textRef: d.extraction.textRef });
      return [{ id: d.id, label: `${d.stock.nseSymbol ?? d.stock.name} ${d.docType} filed ${d.filedAt.toISOString().slice(0, 10)}`, filedAt: d.filedAt }];
    });
  }

  async pdf(doc: OcrDoc): Promise<Uint8Array> {
    return this.blobs.get(this.meta.get(doc.id)!.blobPath);
  }

  async textByPage(doc: OcrDoc): Promise<string[]> {
    return JSON.parse(Buffer.from(await this.blobs.get(this.meta.get(doc.id)!.textRef)).toString('utf8')) as string[];
  }

  /** A recovered document gets the OCR pages as its text (`text_ref`); a document that is not keeps its text layer. */
  async store(id: number, s: OcrStored): Promise<void> {
    let textRef: string | undefined;
    if (s.ocr.recovered) {
      const json = Buffer.from(JSON.stringify(s.textByPage));
      textRef = (await this.blobs.put(createHash('sha256').update(json).digest('hex'), json)).path;
    }
    await this.db.extraction.update({
      where: { documentId: id },
      data: { ...(textRef && { textRef, ocrUsed: true }), needsOcr: s.needsOcr, confidence: s.confidence, ocr: { ...s.ocr, pages: s.ocr.pages.map((p) => ({ ...p })) } },
    });
  }
}
