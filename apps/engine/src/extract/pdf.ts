import { extractText } from 'unpdf';
import type { BlobStore } from '../blob/types.ts';
import type { DocType } from '../sources/types.ts';

/** Page numbers (1-based) where each annual-report section starts. */
export interface ArSections {
  auditorReport: number[];
  mdna: number[];
  borrowings: number[];
  relatedParty: number[];
  contingentLiabilities: number[];
}

/** §2 Extraction. xbrlFacts arrive with B-07; ocrUsed stays false until B-06b. */
export interface Extraction {
  textByPage: string[];
  sections: ArSections | null;
  xbrlFacts: null;
  needsOcr: boolean;
  ocrUsed: false;
  /** Pages (1-based) with fewer than LOW_TEXT_CHARS non-whitespace characters: candidates for OCR. */
  lowTextPages: number[];
  /** Share of pages with a usable text layer. */
  confidence: number;
}

export interface Extractor {
  extract(doc: { docType: DocType; blobPath: string }): Promise<Extraction>;
}

export const LOW_TEXT_CHARS = 200;
// D22: OCR only when low-text pages are a real part of the document, so one signature page or an AR's photo and
// divider pages do not flag it (scanned results seen: 10/13, 12/14, 14/15 low-text pages; ARs 1-2 %).
export const NEEDS_OCR_MIN_PAGES = 2;
export const NEEDS_OCR_MIN_SHARE = 0.25;

// Loose patterns locate mentions; the auditor report also needs its salutation, so a cross-reference is not a start.
const AUDITOR = /independent\s+auditors?[’'`]?s?[’'`]?\s+report/i;
const PATTERNS: Record<keyof ArSections, RegExp> = {
  auditorReport: AUDITOR,
  mdna: /management[’'`]?s?\s+discussion\s+(and|&)\s+analysis/i,
  borrowings: /(^|\s)(note\s*)?\d{1,2}(\.\d+)?[.:)]?\s+(non-current\s+|current\s+)?borrowings\b/i,
  relatedParty: /related\s+party\s+(transactions|disclosures)/i,
  contingentLiabilities: /contingent\s+liabilities/i,
};
const TO_THE_MEMBERS = /to\s+the\s+members\s+of/i;
const TOC_MIN_SECTIONS = 3; // a page naming 3+ different sections is a contents/index page, not a section

export function splitArSections(pages: string[]): ArSections {
  const out: ArSections = { auditorReport: [], mdna: [], borrowings: [], relatedParty: [], contingentLiabilities: [] };
  const keys = Object.keys(PATTERNS) as (keyof ArSections)[];
  pages.forEach((text, i) => {
    const hits = keys.filter((k) => PATTERNS[k].test(text));
    if (hits.length >= TOC_MIN_SECTIONS) return;
    for (const k of hits) {
      if (k === 'auditorReport' && !TO_THE_MEMBERS.test(text)) continue;
      out[k].push(i + 1);
    }
  });
  return out;
}

export async function extractPdf(bytes: Uint8Array, docType: DocType): Promise<Extraction> {
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false }); // copy: pdf.js may detach the buffer
  const lowTextPages = text.flatMap((t, i) => (t.replace(/\s/g, '').length < LOW_TEXT_CHARS ? [i + 1] : []));
  return {
    textByPage: text,
    sections: docType === 'ANNUAL_REPORT' ? splitArSections(text) : null,
    xbrlFacts: null,
    needsOcr: lowTextPages.length >= NEEDS_OCR_MIN_PAGES && lowTextPages.length >= NEEDS_OCR_MIN_SHARE * text.length,
    ocrUsed: false,
    lowTextPages,
    confidence: text.length ? (text.length - lowTextPages.length) / text.length : 0,
  };
}

export class PdfExtractor implements Extractor {
  private readonly blobs: BlobStore;

  constructor(blobs: BlobStore) {
    this.blobs = blobs;
  }

  async extract(doc: { docType: DocType; blobPath: string }): Promise<Extraction> {
    return extractPdf(await this.blobs.get(doc.blobPath), doc.docType);
  }
}
