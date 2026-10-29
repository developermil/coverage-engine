import { type OcrEngine, type OcrPage, ocrDocument } from '../extract/ocr.ts';
import type { JobLog, StageReport } from './job-log.ts';

export interface OcrDoc {
  id: number;
  label: string;
  filedAt: Date;
}

/** Stored in `extraction.ocr` (D112): how the text was made, page by page. */
export interface OcrInfo {
  method: 'ocr';
  recovered: boolean;
  reason: string | null;
  pages: OcrPage[];
  meanConf: number | null;
  ms: number;
}

export interface OcrStored {
  /** The pages after OCR; written as the document's text only when recovered. */
  textByPage: string[];
  needsOcr: boolean;
  /** Share of pages that give text after OCR (the extraction's confidence, as D22 counts it for a text layer). */
  confidence: number;
  ocr: OcrInfo;
}

export interface OcrRepo extends JobLog {
  /** needs_ocr documents not tried yet (no `extraction.ocr`), newest filing first; `ids` lists exactly those (tried or not). */
  listToOcr(ids?: number[]): Promise<OcrDoc[]>;
  pdf(doc: OcrDoc): Promise<Uint8Array>;
  textByPage(doc: OcrDoc): Promise<string[]>;
  store(id: number, s: OcrStored): Promise<void>;
}

export interface OcrReport extends StageReport {
  recovered: number;
  notRecovered: number;
  deferred: number;
  rows: { id: number; label: string; pages: number; ocrPages: number; meanConf: number | null; recovered: boolean; minutes: number; reason: string | null }[];
}

/**
 * D112 (D27 pulled forward): local OCR of needs_ocr documents. A recovered document (≥ 50 % of pages give text) gets the
 * OCR text as its extraction and needs_ocr false, so analyse and the quote check (I3) read it like a text layer; otherwise
 * it keeps needs_ocr with the reason. Past `deadline` the rest waits for the next slot (nothing half-stored).
 */
export async function runOcr(o: { repo: OcrRepo; engine: OcrEngine; ids?: number[]; deadline?: Date; now?: () => Date; log?: (m: string) => void }): Promise<OcrReport> {
  const { repo, now = () => new Date(), log = console.error } = o;
  const jobRunId = await repo.startJob('ocr');
  const docs = await repo.listToOcr(o.ids);
  const rows: OcrReport['rows'] = [];
  const failures: string[] = [];
  let deferred = 0;
  for (const [i, doc] of docs.entries()) {
    if (o.deadline && now() >= o.deadline) {
      deferred = docs.length - i;
      log(`ocr: deadline ${o.deadline.toISOString()} reached; ${deferred} document(s) wait for the next slot`);
      break;
    }
    try {
      const r = await ocrDocument({ bytes: await repo.pdf(doc), textByPage: await repo.textByPage(doc), engine: o.engine, deadline: o.deadline, now });
      if (r.deferred) {
        deferred = docs.length - i;
        log(`ocr: deadline reached during #${doc.id}; ${deferred} document(s) wait for the next slot`);
        break;
      }
      const confs = r.pages.flatMap((p) => (p.source === 'ocr' && p.conf !== null ? [p.conf] : []));
      const meanConf = confs.length ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 10) / 10 : null;
      const withText = r.pages.filter((p) => p.chars >= 200).length;
      await repo.store(doc.id, { textByPage: r.textByPage, needsOcr: !r.recovered, confidence: r.pages.length ? withText / r.pages.length : 0, ocr: { method: 'ocr', recovered: r.recovered, reason: r.reason, pages: r.pages, meanConf, ms: r.ms } });
      const row = { id: doc.id, label: doc.label, pages: r.pages.length, ocrPages: r.pages.filter((p) => p.source === 'ocr').length, meanConf, recovered: r.recovered, minutes: Math.round(r.ms / 600) / 100, reason: r.reason };
      rows.push(row);
      log(`ocr: #${doc.id} ${doc.label}: pages=${row.pages} ocr_pages=${row.ocrPages} mean_conf=${meanConf ?? '-'} recovered=${r.recovered ? 'yes' : 'no'} minutes=${row.minutes}${r.reason ? ` (${r.reason})` : ''}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(`#${doc.id}: ${message}`);
      log(`ocr: #${doc.id} failed: ${message}`);
    }
  }
  const recovered = rows.filter((r) => r.recovered).length;
  const result = { ok: failures.length === 0, nIn: docs.length, nOut: rows.length, error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, recovered, notRecovered: rows.length - recovered, deferred, rows };
}
