import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { LOW_TEXT_CHARS } from './pdf.ts';

const run = promisify(execFile);

/** D112: OCR at most this many pages and this long per document. */
export const OCR_MAX_PAGES = 80;
export const OCR_DOC_TIMEOUT_MS = 10 * 60_000;
/** D112: a document is recovered when at least this share of its pages gives text (≥ LOW_TEXT_CHARS, as D22). */
export const OCR_RECOVER_SHARE = 0.5;
export const OCR_DPI = 300;

/** D112: in the 05:30 sweep, OCR stops at 07:15 IST so the 07:30 digest is never late; the rest waits for the next slot. */
export const sweepOcrDeadline = (istDate: string) => new Date(`${istDate}T07:15:00+05:30`);

/** One page image → text with the mean word confidence (0–100; null when no word was read). */
export interface OcrEngine {
  page(pdfPath: string, page: number): Promise<{ text: string; conf: number | null }>;
}

export interface OcrPage {
  page: number;
  source: 'text' | 'ocr' | 'none'; // text layer kept; OCR text; not OCR'd (over the page cap or the time limit)
  conf: number | null;
  chars: number;
}

export interface OcrResult {
  textByPage: string[];
  pages: OcrPage[];
  recovered: boolean;
  reason: string | null;
  deferred: boolean; // the sweep deadline passed mid-document: store nothing, the next slot starts it again
  ms: number;
}

const chars = (t: string) => t.replace(/\s/g, '').length;
const givesText = (t: string) => chars(t) >= LOW_TEXT_CHARS;

/** True when pdftoppm and tesseract (with eng) are on PATH (the image installs them; the PC may not). */
export function ocrAvailable(): boolean {
  try {
    execFileSync('pdftoppm', ['-v'], { stdio: 'ignore' });
    return execFileSync('tesseract', ['--list-langs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\s+/).includes('eng');
  } catch {
    return false;
  }
}

/**
 * Text from tesseract's TSV: words (level 5) joined by spaces within a line, lines by newlines, a blank line between
 * paragraphs; the confidence is the mean of the words' (conf ≥ 0).
 */
export function parseTesseractTsv(tsv: string): { text: string; conf: number | null } {
  const lines: string[] = [];
  const confs: number[] = [];
  let key = '';
  let par = '';
  let words: string[] = [];
  const flush = () => {
    if (words.length) lines.push(words.join(' '));
    words = [];
  };
  for (const row of tsv.split('\n').slice(1)) {
    const c = row.split('\t');
    if (c[0] !== '5' || c.length < 12) continue;
    const word = c.slice(11).join('\t').trim();
    if (!word) continue;
    const k = `${c[2]}.${c[3]}.${c[4]}`;
    if (k !== key) {
      flush();
      const p = `${c[2]}.${c[3]}`;
      if (par && p !== par) lines.push('');
      par = p;
      key = k;
    }
    words.push(word);
    const conf = Number(c[10]);
    if (conf >= 0) confs.push(conf);
  }
  flush();
  return { text: lines.join('\n'), conf: confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : null };
}

/** poppler `pdftoppm` (300 dpi, grey) + `tesseract` (eng), one page at a time, all local (no API). */
export class TesseractEngine implements OcrEngine {
  private readonly timeoutMs: number;

  constructor(timeoutMs = 3 * 60_000) {
    this.timeoutMs = timeoutMs;
  }

  async page(pdfPath: string, page: number): Promise<{ text: string; conf: number | null }> {
    const base = `${pdfPath}-p${page}`;
    await run('pdftoppm', ['-r', String(OCR_DPI), '-gray', '-png', '-f', String(page), '-l', String(page), '-singlefile', pdfPath, base], { timeout: this.timeoutMs });
    try {
      const { stdout } = await run('tesseract', [`${base}.png`, 'stdout', '-l', 'eng', 'tsv'], { timeout: this.timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, OMP_THREAD_LIMIT: '1' } });
      return parseTesseractTsv(stdout);
    } finally {
      await rm(`${base}.png`, { force: true });
    }
  }
}

/**
 * D112: OCR the low-text pages (D22: < LOW_TEXT_CHARS) of one document, at most OCR_MAX_PAGES pages and OCR_DOC_TIMEOUT_MS;
 * pages with a text layer keep it (it is exact). Recovered when ≥ 50 % of all pages give text afterwards.
 */
export async function ocrDocument(o: { bytes: Uint8Array; textByPage: string[]; engine: OcrEngine; deadline?: Date; now?: () => Date }): Promise<OcrResult> {
  const { now = () => new Date() } = o;
  const t0 = now().getTime();
  const textByPage = [...o.textByPage];
  const pages: OcrPage[] = textByPage.map((t, i) => ({ page: i + 1, source: givesText(t) ? 'text' : 'none', conf: null, chars: chars(t) }));
  const todo = pages.filter((p) => p.source === 'none').slice(0, OCR_MAX_PAGES);
  const dir = await mkdtemp(join(tmpdir(), 'ce-ocr-'));
  let limit: string | null = null;
  try {
    const pdf = join(dir, 'doc.pdf');
    await writeFile(pdf, o.bytes);
    for (const p of todo) {
      if (o.deadline && now() >= o.deadline) return { textByPage: o.textByPage, pages, recovered: false, reason: 'deferred: sweep deadline', deferred: true, ms: now().getTime() - t0 };
      if (now().getTime() - t0 >= OCR_DOC_TIMEOUT_MS) {
        limit = `time limit ${OCR_DOC_TIMEOUT_MS / 60_000} min after ${pages.filter((x) => x.source === 'ocr').length} OCR pages`;
        break;
      }
      const r = await o.engine.page(pdf, p.page);
      if (chars(r.text) > chars(textByPage[p.page - 1]!)) textByPage[p.page - 1] = r.text;
      Object.assign(p, { source: 'ocr', conf: r.conf === null ? null : Math.round(r.conf * 10) / 10, chars: chars(textByPage[p.page - 1]!) });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const withText = textByPage.filter(givesText).length;
  const recovered = textByPage.length > 0 && withText >= OCR_RECOVER_SHARE * textByPage.length;
  const capped = pages.filter((p) => p.source === 'none').length > 0 && !limit && todo.length === OCR_MAX_PAGES ? `page cap ${OCR_MAX_PAGES}; ` : '';
  const reason = recovered ? null : `${capped}${limit ? `${limit}; ` : ''}${withText} of ${textByPage.length} pages give text after OCR (< 50 %)`;
  return { textByPage, pages, recovered, reason, deferred: false, ms: now().getTime() - t0 };
}
