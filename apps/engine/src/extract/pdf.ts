import { extractText, getDocumentProxy } from 'unpdf';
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
  /** D122 (7): set when pdf.js could not open the file and its pages were read from a rebuilt page tree (order = file order). */
  recovery?: { method: 'page-tree-rebuild'; pages: number };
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

/** D122 (7): a download cut short: no `%%EOF` in the last 1 KiB (a linearized file's first-page `%%EOF` does not count). */
export function isTruncatedPdf(bytes: Uint8Array): boolean {
  return !Buffer.from(bytes.subarray(Math.max(0, bytes.length - 1024))).toString('latin1').includes('%%EOF');
}

/** The page objects (`N G obj << … /Type /Page … >>`) found by scanning the bytes, in file order, each object once. */
function pageObjects(s: string): string[] {
  const seen = new Set<string>();
  for (const m of s.matchAll(/(\d+)\s+(\d+)\s+obj\b/g)) {
    const end = s.indexOf('endobj', m.index);
    const body = s.slice(m.index + m[0].length, end < 0 ? Math.min(s.length, m.index + 20_000) : end);
    if (/^\s*<</.test(body) && /\/Type\s*\/Page(?![s\w])/.test(body)) seen.add(`${m[1]} ${m[2]} R`);
  }
  return [...seen];
}

/**
 * D122 (7): pdf.js gives up on a file whose trailer / Root / page tree is broken ("Invalid Root reference", "Invalid PDF
 * structure"). This appends a new page tree (every page object found, in file order), a catalog and a trailer, and lets
 * pdf.js rebuild the xref; each page that still fails reads as empty. Null when no page object is found or pdf.js still fails.
 */
export async function readRebuilt(bytes: Uint8Array): Promise<string[] | null> {
  const s = Buffer.from(bytes).toString('latin1');
  const kids = pageObjects(s);
  if (!kids.length) return null;
  const top = Math.max(0, ...[...s.matchAll(/(\d+)\s+\d+\s+obj\b/g)].map((m) => Number(m[1])));
  const tail = [
    '', `${top + 1} 0 obj`, `<</Type/Pages/Count ${kids.length}/Kids[${kids.join(' ')}]>>`, 'endobj',
    `${top + 2} 0 obj`, `<</Type/Catalog/Pages ${top + 1} 0 R>>`, 'endobj', 'trailer', `<</Size ${top + 3}/Root ${top + 2} 0 R>>`, '%%EOF', '',
  ].join('\n');
  try {
    const pdf = await getDocumentProxy(new Uint8Array(Buffer.concat([Buffer.from(bytes), Buffer.from(tail, 'latin1')])));
    const out: string[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      // the same join as unpdf's extractText
      out.push(await pdf.getPage(i).then((p) => p.getTextContent()).then((c) => c.items.flatMap((x) => ('str' in x ? [x.str + (x.hasEOL ? '\n' : '')] : [])).join(''), () => ''));
    }
    return out;
  } catch {
    return null;
  }
}

/** pdf.js first; on a structure error the rebuilt page tree (D122 (7)); a truncated download fails with that reason. */
async function readPages(bytes: Uint8Array): Promise<{ text: string[]; recovery?: Extraction['recovery'] }> {
  try {
    return { text: (await extractText(new Uint8Array(bytes), { mergePages: false })).text }; // copy: pdf.js may detach the buffer
  } catch (err) {
    if (isTruncatedPdf(bytes)) {
      const readable = (await readRebuilt(bytes))?.filter((t) => t.replace(/\s/g, '').length > 0).length ?? 0;
      throw new Error(`truncated download: ${bytes.length} bytes, no %%EOF at the end; ${readable} page object(s) readable; re-fetch needed`, { cause: err });
    }
    const text = await readRebuilt(bytes);
    if (!text) throw err;
    return { text, recovery: { method: 'page-tree-rebuild', pages: text.length } };
  }
}

export async function extractPdf(bytes: Uint8Array, docType: DocType): Promise<Extraction> {
  const { text, recovery } = await readPages(bytes);
  const lowTextPages = text.flatMap((t, i) => (t.replace(/\s/g, '').length < LOW_TEXT_CHARS ? [i + 1] : []));
  return {
    textByPage: text,
    sections: docType === 'ANNUAL_REPORT' ? splitArSections(text) : null,
    xbrlFacts: null,
    needsOcr: lowTextPages.length >= NEEDS_OCR_MIN_PAGES && lowTextPages.length >= NEEDS_OCR_MIN_SHARE * text.length,
    ocrUsed: false,
    lowTextPages,
    confidence: text.length ? (text.length - lowTextPages.length) / text.length : 0,
    ...(recovery && { recovery }),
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
