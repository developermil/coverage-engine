import { createHash } from 'node:crypto';
import type { BlobStore } from '../blob/types.ts';
import type { ArSections, Extraction, Extractor } from '../extract/pdf.ts';
import type { DocType } from '../sources/types.ts';
import type { JobLog, JobRunResult, StageReport } from './job-log.ts';

export interface ExtractDoc {
  id: number;
  docType: DocType;
  sha256: string;
  blobPath: string;
}

export interface ExtractedRow {
  textRef: string;
  sections: ArSections | null;
  needsOcr: boolean;
  confidence: number;
  pages: number;
}

export interface ExtractRepo extends JobLog {
  /** `fetched` documents with a blob, by id. */
  listToExtract(): Promise<ExtractDoc[]>;
  /** Upserts the extraction row and sets fetched → extracted. */
  markExtracted(id: number, row: ExtractedRow): Promise<void>;
  markFailed(id: number, error: string): Promise<void>;
  /** D122 (7): `failed` documents with a blob and no extraction row (failed in extract, not in analyse) → `fetched`; their ids. */
  resetFailed(): Promise<number[]>;
}

export interface ExtractReport extends StageReport {
  failed: number;
  needsOcr: number;
  /** D122 (7): with retryFailed, the failed extractions tried again, and how many of them are extracted now. */
  retried: number;
  recovered: number;
}

/**
 * §2 Extract (B-16b, lifted out of demo.ts): fetched → extracted | failed. Each sha256 is parsed once per run (D21); the
 * pages are stored as a JSON blob (`text_ref`). A needs_ocr document (D22) is still `extracted`: analyse skips it, the digest footer lists it.
 */
export async function runExtract(opts: { repo: ExtractRepo; extractor: Extractor; blobs: BlobStore; retryFailed?: boolean; log?: (msg: string) => void }): Promise<ExtractReport> {
  const { repo, extractor, blobs, log = console.error } = opts;
  const jobRunId = await repo.startJob('extract');
  // D122 (7): `ce extract --retry-failed` runs only the documents whose extraction failed (extraction only: no analysis)
  const retry = opts.retryFailed ? new Set(await repo.resetFailed()) : null;
  const docs = (await repo.listToExtract()).filter((d) => !retry || retry.has(d.id));
  let recovered = 0;
  const bySha = new Map<string, { ex: Extraction; textRef: string }>();
  let nOut = 0;
  let needsOcr = 0;
  const failures: string[] = [];
  for (const doc of docs) {
    try {
      let hit = bySha.get(doc.sha256);
      if (!hit) {
        const ex = await extractor.extract(doc);
        const json = Buffer.from(JSON.stringify(ex.textByPage));
        hit = { ex, textRef: (await blobs.put(createHash('sha256').update(json).digest('hex'), json)).path };
        bySha.set(doc.sha256, hit);
      }
      const { ex, textRef } = hit;
      await repo.markExtracted(doc.id, { textRef, sections: ex.sections, needsOcr: ex.needsOcr, confidence: ex.confidence, pages: ex.textByPage.length });
      nOut++;
      if (retry) recovered++;
      if (ex.recovery) log(`extract: #${doc.id}: read by ${ex.recovery.method} (${ex.recovery.pages} page(s); page order = order in the file)`);
      if (ex.needsOcr) needsOcr++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await repo.markFailed(doc.id, message);
      failures.push(`#${doc.id}: ${message}`);
      log(`extract: #${doc.id} failed: ${message}`);
    }
  }
  const result: JobRunResult = {
    ok: failures.length === 0,
    nIn: docs.length,
    nOut,
    error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null,
  };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, failed: failures.length, needsOcr, retried: retry?.size ?? 0, recovered };
}
