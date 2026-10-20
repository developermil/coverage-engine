import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractPdf, LOW_TEXT_CHARS } from '../src/extract/pdf.ts';
import type { DocType } from '../src/sources/types.ts';

// B-06 done_when on real PDFs. Files are not in git: run `pnpm fixtures:pdf` first, then `pnpm test:fixtures`.
interface FixtureFile {
  name: string;
  kind: 'results' | 'transcript' | 'annual_report' | 'scanned';
  docType: DocType;
}
const { files } = JSON.parse(readFileSync(new URL('./fixtures/pdf/manifest.json', import.meta.url), 'utf8')) as { files: FixtureFile[] };
const DIR = new URL('../../../data/fixtures/pdf/', import.meta.url);

describe('extractor on 10 real fixture PDFs (B-06)', () => {
  it('has all 10 fixtures (3 results, 3 transcripts, 3 ARs, 1 scanned)', () => {
    expect(files.map((f) => f.kind).sort()).toEqual([...Array(3).fill('annual_report'), ...Array(3).fill('results'), 'scanned', ...Array(3).fill('transcript')]);
    for (const f of files) expect(existsSync(new URL(f.name, DIR)), `${f.name} missing: run pnpm fixtures:pdf`).toBe(true);
  });

  it.each(files.map((f) => [f.name, f] as const))('%s', async (_name, f) => {
    const t0 = performance.now();
    const x = await extractPdf(new Uint8Array(readFileSync(new URL(f.name, DIR))), f.docType);
    const ms = Math.round(performance.now() - t0);
    const chars = x.textByPage.join('').replace(/\s/g, '').length;
    console.log(
      `${f.name}: pages=${x.textByPage.length} chars=${chars} lowTextPages=${x.lowTextPages.length} needsOcr=${x.needsOcr} ` +
        `confidence=${x.confidence.toFixed(2)} ms=${ms}${x.sections ? ` sections=${JSON.stringify(x.sections)}` : ''}`,
    );
    if (f.kind === 'scanned') {
      expect(x.needsOcr).toBe(true);
      return;
    }
    expect(chars, 'non-empty text').toBeGreaterThan(0);
    expect(x.needsOcr, 'text-layer file is not flagged for OCR (D22)').toBe(false);
    expect(x.textByPage.some((t) => t.replace(/\s/g, '').length >= LOW_TEXT_CHARS), 'at least one page with a usable text layer').toBe(true);
    if (f.kind === 'annual_report') {
      expect(x.sections!.auditorReport.length, 'auditor report found').toBeGreaterThan(0);
      for (const p of x.sections!.auditorReport) console.log(`  auditor report p${p}: ${x.textByPage[p - 1]!.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }, 600_000);
});
