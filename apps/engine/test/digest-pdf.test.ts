import { describe, expect, it } from 'vitest';
import { getDocumentProxy } from 'unpdf';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import { DISCLAIMER, type DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml, renderShortEmailHtml, widthProblems } from '../src/digest/email.ts';
import { chromiumPath, composeDigestEmail, htmlToPdf, pdfName, printHtml } from '../src/digest/pdf.ts';
import { routeEmails } from '../src/digest/recipients.ts';

const NOW = new Date('2026-10-30T02:00:00Z'); // 07:30 IST
const PDF = 'https://nsearchives.nseindia.com/corporate/AXIS_29102026.pdf';
const sig = (symbol: string, severity: number, over: Partial<SignalRow> = {}): SignalRow => ({
  stock: { symbol, name: `${symbol} Limited` }, ruleId: 'demand_inflection', kind: 'qual', severity, text: `${symbol} says demand improved`,
  link: PDF, page: 3, quote: 'QUOTE-TEXT Rural demand improved sequentially in the quarter', detectedAt: NOW, filedAt: NOW, ...over,
});
const footer: DigestFooter = {
  discovered: 40, analysed: 30, failed: [{ label: 'X RESULTS', url: PDF, error: 'schema' }], needsOcr: [{ label: 'Y ANNUAL_REPORT', url: PDF }], sourcesUnreachable: [],
  spendInr: 46.52, capInr: 200, staleDays: 100, staleStocks: [], backlog: 3, skippedPrompts: [], linkOnly: [],
};
// 4 card stocks (score 5 + 4 = 9 ≥ 5) and one overflow-free low stock
const signals = ['AAA', 'BBB', 'CCC', 'DDD'].flatMap((s, i) => [sig(s, 5, { page: i + 2 }), sig(s, 4, { ruleId: 'tone_shift', page: 7, text: `${s} tone` })]);
const d = buildDigest({ forDate: '2026-10-30', now: NOW, signals, footer, maxCards: 20, cardThreshold: 5 });

describe('short email (D111)', () => {
  it('date, card count, each card stock with score and its top signal type + page link, counts, disclaimer; no quotes; 600 px', async () => {
    const html = await renderShortEmailHtml(d);
    expect(html).toContain('2026-10-30');
    expect(html).toMatch(/4 card\(s\)/);
    for (const c of d.cards) expect(html).toContain(`data-short-card="${c.stock.symbol}"`);
    expect(html).toContain('score 9');
    expect(html).toContain(`href="${PDF}#page=2"`);
    expect(html).toContain('demand_inflection');
    expect(html).not.toContain('QUOTE-TEXT');
    expect(html).toMatch(/Checklist updates: 0/);
    expect(html).toMatch(/Failed: 1 · Scanned, needs OCR[^:]*: 1/);
    expect(html).toContain(DISCLAIMER);
    expect(widthProblems(html)).toEqual([]);
    expect(Buffer.byteLength(html)).toBeLessThan(Buffer.byteLength(await renderEmailHtml(d)));
  });
  it('the PDF file name', () => {
    expect(pdfName('2026-10-30', 'analyst-bfsi-01')).toBe('prebell-digest-2026-10-30-analyst-bfsi-01.pdf');
    expect(pdfName('2026-10-30', null)).toBe('prebell-digest-2026-10-30-all.pdf');
  });
});

describe('PDF attachment from the same DigestJSON (D111)', () => {
  const exe = chromiumPath();
  it('print HTML: A4, a page break between cards', async () => {
    const p = printHtml(await renderEmailHtml(d));
    expect(p).toMatch(/@page\s*\{\s*size:\s*A4/);
    expect(p).toMatch(/break-before:\s*page/);
  });
  it.skipIf(!exe)('renders a PDF that opens: ≥ 1 page per card stock, < 5 MB, quotes and page links inside', async () => {
    const t0 = Date.now();
    const pdf = await htmlToPdf(printHtml(await renderEmailHtml(d)), { executablePath: exe!, timeoutMs: 60_000 });
    const doc = await getDocumentProxy(new Uint8Array(pdf));
    const links: string[] = [];
    let text = '';
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      for (const a of await page.getAnnotations()) if (a.subtype === 'Link' && a.url) links.push(a.url);
      text += (await page.getTextContent()).items.map((x) => ('str' in x ? x.str : '')).join(' ');
    }
    console.log(`D111 pdf: pages=${doc.numPages} cards=${d.cards.length} bytes=${pdf.length} links=${links.length} ms=${Date.now() - t0}`);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(doc.numPages).toBeGreaterThanOrEqual(d.cards.length);
    expect(pdf.length).toBeLessThan(5 * 1024 * 1024);
    expect(links).toContain(`${PDF}#page=2`);
    expect(text).toContain('QUOTE-TEXT');
  }, 90_000);
  it.skipIf(!exe)('composes the short email with the PDF attached', async () => {
    const e = await composeDigestEmail({ digest: d, tenantId: 'analyst-bfsi-01', renderPdf: (html) => htmlToPdf(html, { executablePath: exe!, timeoutMs: 60_000 }), log: () => {} });
    expect(e.fallback).toBeNull();
    expect(e.html).not.toContain('QUOTE-TEXT');
    expect(e.attachments).toHaveLength(1);
    expect(e.attachments[0]).toMatchObject({ filename: 'prebell-digest-2026-10-30-analyst-bfsi-01.pdf', contentType: 'application/pdf' });
  }, 90_000);
});

describe('never miss a digest (D111 fallback)', () => {
  it('a failed render sends the full HTML email, no attachment, and logs it', async () => {
    const logs: string[] = [];
    const e = await composeDigestEmail({ digest: d, tenantId: 'analyst-bfsi-01', renderPdf: async () => { throw new Error('no chromium'); }, log: (m) => logs.push(m) });
    expect(e.attachments).toEqual([]);
    expect(e.html).toContain('QUOTE-TEXT');
    expect(e.fallback).toMatch(/no chromium/);
    expect(logs.join('\n')).toMatch(/PDF render failed.*full HTML email instead/);
  });
  it('a render over the time limit sends the full HTML email', async () => {
    const logs: string[] = [];
    const e = await composeDigestEmail({ digest: d, tenantId: null, renderPdf: () => new Promise(() => {}), timeoutMs: 50, log: (m) => logs.push(m) });
    expect(e.attachments).toEqual([]);
    expect(e.html).toContain('QUOTE-TEXT');
    expect(e.fallback).toMatch(/50 ms/);
  });
  it('the attachment travels through routing (shadow and live)', () => {
    const att = [{ filename: 'x.pdf', content: Buffer.from('%PDF-'), contentType: 'application/pdf' }];
    const email = { tenantId: 't-1', stockCount: 1, subject: 's', html: '<p>h</p>', attachments: att };
    expect(routeEmails({ emails: [email], live: false, smtpUser: 'u', env: {}, log: () => {} })[0]!.attachments).toBe(att);
    expect(routeEmails({ emails: [email], live: true, smtpUser: 'u', env: { DIGEST_TO_T_1: 'a@b.test' }, log: () => {} })[0]!.attachments).toBe(att);
  });
});
