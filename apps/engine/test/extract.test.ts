import { describe, expect, it } from 'vitest';
import { extractPdf, splitArSections } from '../src/extract/pdf.ts';

/** Minimal valid PDF: one page per string, each drawn as a single Helvetica text line (xref offsets computed). */
function makePdf(pages: string[]): Uint8Array {
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const stream = text ? `BT /F1 6 Tf 20 700 Td (${text.replace(/[()\\]/g, '')}) Tj ET` : '';
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const LONG = 'RevenuefromoperationsProfitbeforetaxEarningspershare'.repeat(5); // 250 non-whitespace chars

describe('extractPdf (B-06)', () => {
  it('returns text per page; a text-only document has needsOcr=false and confidence 1', async () => {
    const x = await extractPdf(makePdf([LONG, `${LONG} page two`]), 'RESULTS');
    expect(x.textByPage).toHaveLength(2);
    expect(x.textByPage[0]).toContain('Revenuefromoperations');
    expect(x).toMatchObject({ needsOcr: false, ocrUsed: false, lowTextPages: [], confidence: 1, sections: null });
  });

  it('D22: needsOcr when ≥ 2 pages are low-text (< 200 non-whitespace chars) and they are ≥ 25 % of pages', async () => {
    const x = await extractPdf(makePdf([LONG, '', 'short signature page']), 'RESULTS');
    expect(x.lowTextPages).toEqual([2, 3]);
    expect(x.needsOcr).toBe(true);
    expect(x.confidence).toBeCloseTo(1 / 3);
    const quarter = await extractPdf(makePdf([LONG, LONG, LONG, LONG, LONG, LONG, '', '']), 'RESULTS'); // 2/8 = 25 %
    expect(quarter.needsOcr).toBe(true);
  });

  it('D22: one low-text page (signature, divider) or a small share of photo pages does not set needsOcr', async () => {
    const letter = await extractPdf(makePdf([LONG, LONG, 'Yours faithfully']), 'RESULTS');
    expect([letter.lowTextPages, letter.needsOcr]).toEqual([[3], false]);
    const report = await extractPdf(makePdf([LONG, '', LONG, LONG, LONG, LONG, LONG, '', LONG]), 'ANNUAL_REPORT'); // 2/9 < 25 %
    expect([report.lowTextPages, report.needsOcr]).toEqual([[2, 8], false]);
  });

  it('runs the section splitter only for annual reports', async () => {
    const pages = [LONG, `INDEPENDENT AUDITORS REPORT To the Members of Example Limited ${LONG}`];
    expect((await extractPdf(makePdf(pages), 'ANNUAL_REPORT')).sections?.auditorReport).toEqual([2]);
    expect((await extractPdf(makePdf(pages), 'TRANSCRIPT')).sections).toBeNull();
  });
});

describe('splitArSections (B-06)', () => {
  const toc = 'Contents Management Discussion and Analysis 40 Independent Auditor’s Report 120 Related Party Transactions 200 Contingent Liabilities 210';
  const pages = [
    toc,
    'Management Discussion and Analysis Economic overview ...',
    'INDEPENDENT AUDITOR’S REPORT To the Members of Example Limited Report on the Audit of the Standalone Financial Statements',
    '18. Borrowings Non-current secured term loans ...',
    'Note 32 Related party disclosures Names of related parties ...',
    '33 Contingent liabilities and commitments ...',
    "Independent Auditor's Report To the Members of Example Limited Report on the Audit of the Consolidated Financial Statements",
  ];

  it('finds each section start page (1-based) and skips table-of-contents pages', () => {
    expect(splitArSections(pages)).toEqual({
      auditorReport: [3, 7],
      mdna: [2],
      borrowings: [4],
      relatedParty: [5],
      contingentLiabilities: [6],
    });
  });

  it('a page that only mentions the auditor report (no "To the Members of") is not the report', () => {
    expect(splitArSections(['as stated in the Independent Auditor’s Report on page 120']).auditorReport).toEqual([]);
  });
});
