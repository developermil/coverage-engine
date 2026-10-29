import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractPdf } from '../src/extract/pdf.ts';
import { ocrAvailable, ocrDocument, type OcrEngine, OCR_MAX_PAGES, OCR_DOC_TIMEOUT_MS, TesseractEngine, sweepOcrDeadline } from '../src/extract/ocr.ts';
import { runOcr } from '../src/stages/ocr.ts';
import { MemoryOcrRepo } from '../src/stages/memory-ocr-repo.ts';
import { verifyQuotes } from '../src/signals/qual.ts';

const SCANNED = readFileSync(new URL('./fixtures/ocr/scanned-2p.pdf', import.meta.url));
const LINE = 'Net interest income grew 14 per cent year on year to Rs 2,431 crore. '.repeat(4);
const at = (iso: string) => new Date(iso);

/** A fake engine: page n → `texts[n - 1]` with confidence 90, ticking the fake clock by `msPerPage`. */
function fake(texts: string[], clock?: { t: number }, msPerPage = 0): OcrEngine & { calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    async page(_pdf, n) {
      calls.push(n);
      if (clock) clock.t += msPerPage;
      return { text: texts[n - 1] ?? '', conf: 90 };
    },
  };
}

describe('OCR one document (D112)', () => {
  it('OCRs only the low-text pages; text-layer pages keep their text; ≥ 50 % of pages with text → recovered', async () => {
    const layer = ['', LINE, '', ''];
    const e = fake(['', '', LINE, '']);
    const r = await ocrDocument({ bytes: SCANNED, textByPage: layer, engine: e });
    expect(e.calls).toEqual([1, 3, 4]);
    expect(r.textByPage[1]).toBe(LINE);
    expect(r.textByPage[2]).toBe(LINE);
    expect(r.pages.map((p) => p.source)).toEqual(['ocr', 'text', 'ocr', 'ocr']);
    expect(r.recovered).toBe(true); // 2 of 4 pages give text
    expect(r.reason).toBeNull();
  });
  it('under 50 % → not recovered, with the reason', async () => {
    const r = await ocrDocument({ bytes: SCANNED, textByPage: ['', '', '', LINE], engine: fake(['short', '', '', '']) });
    expect(r.recovered).toBe(false);
    expect(r.reason).toMatch(/1 of 4 pages give text after OCR \(< 50 %\)/);
  });
  it(`caps the OCR at ${OCR_MAX_PAGES} pages and ${OCR_DOC_TIMEOUT_MS / 60_000} min per document`, async () => {
    const many = Array.from({ length: 100 }, () => '');
    const e = fake(Array.from({ length: 100 }, () => LINE));
    const r = await ocrDocument({ bytes: SCANNED, textByPage: many, engine: e });
    expect(e.calls).toHaveLength(OCR_MAX_PAGES);
    expect(r.recovered).toBe(true);
    const clock = { t: 0 };
    const slow = fake(Array.from({ length: 100 }, () => LINE), clock, 60_000);
    const t = await ocrDocument({ bytes: SCANNED, textByPage: many, engine: slow, now: () => new Date(clock.t) });
    expect(slow.calls).toHaveLength(10);
    expect(t.recovered).toBe(false);
    expect(t.reason).toMatch(/time limit/);
  });
  it('past the sweep deadline mid-document → deferred, nothing stored', async () => {
    const clock = { t: at('2026-10-30T01:40:00Z').getTime() }; // 07:10 IST
    const e = fake(Array.from({ length: 20 }, () => LINE), clock, 120_000);
    const r = await ocrDocument({ bytes: SCANNED, textByPage: Array.from({ length: 20 }, () => ''), engine: e, deadline: sweepOcrDeadline('2026-10-30'), now: () => new Date(clock.t) });
    expect(r.deferred).toBe(true);
    expect(e.calls.length).toBeLessThan(5);
  });
  it('the sweep deadline is 07:15 IST of the slot date', () => {
    expect(sweepOcrDeadline('2026-10-30').toISOString()).toBe('2026-10-30T01:45:00.000Z');
  });
});

describe('OCR stage (D112)', () => {
  it('stores recovered text (method ocr, per-page confidence), keeps needs_ocr with a reason otherwise, defers after the deadline', async () => {
    const repo = new MemoryOcrRepo();
    repo.add({ id: 1, textByPage: ['', '', LINE], filedAt: at('2026-10-27T10:00:00Z') });
    repo.add({ id: 2, textByPage: ['', '', '', '', LINE], filedAt: at('2026-10-27T10:00:00Z') });
    repo.add({ id: 3, textByPage: ['', ''], filedAt: at('2026-10-27T10:00:00Z') });
    // 06:30 IST; 20 min a page: #1 and #2 hit the 10-min limit after one page each, #3 starts 07:10 and meets 07:15 mid-way
    const clock = { t: at('2026-10-30T01:00:00Z').getTime() };
    const engine: OcrEngine = { async page(_p, n) { clock.t += 20 * 60_000; return { text: n === 1 ? LINE : '', conf: 80 }; } };
    const r = await runOcr({ repo, engine, deadline: sweepOcrDeadline('2026-10-30'), now: () => new Date(clock.t), log: () => {} });
    expect(r).toMatchObject({ recovered: 1, notRecovered: 1, deferred: 1 });
    expect(repo.rows.get(1)!.stored).toMatchObject({ needsOcr: false, ocr: { method: 'ocr', recovered: true } });
    expect(repo.rows.get(1)!.stored!.ocr.pages[0]).toMatchObject({ page: 1, source: 'ocr', conf: 80 });
    expect(repo.rows.get(2)!.stored).toMatchObject({ needsOcr: true, ocr: { recovered: false } });
    expect(repo.rows.get(2)!.stored!.ocr.reason).toMatch(/< 50 %/);
    expect(repo.rows.get(3)!.stored).toBeUndefined(); // deferred to the next slot
    expect(repo.jobRuns[0]).toMatchObject({ stage: 'ocr', nIn: 3, nOut: 2 });
  });
});

describe.skipIf(!ocrAvailable())('real OCR: pdftoppm 300 dpi + tesseract eng (D112)', () => {
  it('a scanned fixture page gives text, and a quote from it verifies like a text layer (I3)', async () => {
    const layer = await extractPdf(SCANNED, 'RESULTS');
    expect(layer.needsOcr).toBe(true);
    const t0 = Date.now();
    const r = await ocrDocument({ bytes: SCANNED, textByPage: layer.textByPage, engine: new TesseractEngine() });
    console.log(`D112 real OCR: pages=${r.pages.length} conf=${r.pages.map((p) => p.conf?.toFixed(1)).join(',')} recovered=${r.recovered} ms=${Date.now() - t0}`);
    expect(r.recovered).toBe(true);
    expect(r.textByPage[0]).toMatch(/Net interest income grew 14 per cent/);
    const sig = { type: 'demand_inflection', severity: 3, evidence_page: 1, evidence_quote: 'driven by strong disbursement growth in rural markets' };
    const { kept, dropped } = verifyQuotes([sig], r.textByPage, { prose: true });
    expect(dropped).toEqual([]);
    expect(kept[0]!.match.ratio).toBe(1);
  }, 120_000);
});
