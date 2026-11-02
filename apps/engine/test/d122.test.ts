import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clientSection } from '../src/analyse/prompt-test.ts';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml } from '../src/digest/email.ts';
import { pagesAnalysed, pagesAnalysedText } from '../src/digest/labels.ts';
import { digestOutPaths } from '../src/digest/out-paths.ts';
import { digestRow } from '../src/digest/record.ts';
import { extractPdf, isTruncatedPdf } from '../src/extract/pdf.ts';
import type { ClientPromptSpec } from '../src/llm/client-prompt.ts';
import { runExtract } from '../src/stages/extract.ts';
import { MemoryExtractRepo } from '../src/stages/memory-extract-repo.ts';
import { PdfExtractor } from '../src/extract/pdf.ts';
import { buildTenantDigests } from '../src/tenants/tenants.ts';
import { makePdf } from './make-pdf.ts';

// S48 / D122: the cheap fixes. Each block was written failing first.

const NOW = new Date('2026-11-02T02:00:00Z');
const PDF = 'https://nsearchives.nseindia.com/corporate/X_29102026.pdf';
const sig = (symbol: string, severity: number, over: Partial<SignalRow> = {}): SignalRow => ({
  stock: { symbol, name: `${symbol} Limited` }, ruleId: 'demand_inflection', kind: 'qual', severity, text: `${symbol} says demand improved`,
  link: PDF, page: 3, quote: 'Rural demand improved sequentially', detectedAt: NOW, filedAt: NOW, ...over,
});
const FOOTER: DigestFooter = {
  discovered: 52, analysed: 30, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 46.52, capInr: 200, staleDays: 100,
  staleStocks: [{ symbol: 'S01', lastPeriodEnd: null }, { symbol: 'S21', lastPeriodEnd: null }, { symbol: 'S30', lastPeriodEnd: null }], backlog: 0, skippedPrompts: [],
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');
const stocks = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, isin: `INE${i + 1}`, nseSymbol: `S${String(i + 1).padStart(2, '0')}`, bseCode: null }));
const tenants = [{ id: 'analyst-bfsi-01', stockIds: [1, 2, 3] }, { id: 'milind', stockIds: [21, 22] }];

describe('D122 (2): "Checked N filings" counts only the tenant\'s watchlist stocks', () => {
  it('discoveredBySymbol → each tenant footer counts its own stocks; the analyst line says so', async () => {
    const footer = { ...FOOTER, discoveredBySymbol: { S01: 3, S02: 1, S21: 2, S30: 4 } };
    const out = buildTenantDigests({ tenants, stocks, forDate: '2026-11-02', now: NOW, signals: [], footer, maxCards: 20, cardThreshold: 5 });
    expect(out.map((d) => [d.tenantId, d.digest.footer.discovered])).toEqual([['analyst-bfsi-01', 4], ['milind', 2]]);
    expect(out.every((d) => d.digest.footer.discoveredBySymbol === undefined)).toBe(true); // the per-stock map is not shipped
    const html = await renderEmailHtml(out[0]!.digest, { audience: 'analyst', stocks: 3 });
    expect(text(html)).toContain('Checked 4 filings across 3 stocks in the last 24 h');
  });
});

describe('D122 (3): ce digest --out never overwrites a tenant serve copy', () => {
  const serveDir = resolve('data/digests');
  it('no --out: the serve paths, as before', () => {
    expect(digestOutPaths({ tenantIds: ['a', 'b'], forDate: '2026-11-02', serveDir })).toEqual([join(serveDir, 'a', '2026-11-02.html'), join(serveDir, 'b', '2026-11-02.html')]);
    expect(digestOutPaths({ tenantIds: [null], forDate: '2026-11-02', serveDir })).toEqual([join(serveDir, '2026-11-02.html')]);
  });
  it('--out: only the given path (one tenant) or path-<tenant>.html (several)', () => {
    const out = resolve('tmp/x.html');
    expect(digestOutPaths({ tenantIds: ['a'], forDate: '2026-11-02', outFile: 'tmp/x.html', serveDir })).toEqual([out]);
    expect(digestOutPaths({ tenantIds: ['a', 'b'], forDate: '2026-11-02', outFile: 'tmp/x.html', serveDir })).toEqual([resolve('tmp/x-a.html'), resolve('tmp/x-b.html')]);
  });
  it('--out inside the serve dir is refused', () => {
    expect(() => digestOutPaths({ tenantIds: ['a'], forDate: '2026-11-02', outFile: 'data/digests/a/2026-11-02.html', serveDir })).toThrow(/serve dir/);
    expect(() => digestOutPaths({ tenantIds: [null], forDate: '2026-11-02', outFile: join(serveDir, 'x.html'), serveDir })).toThrow(/serve dir/);
    expect(() => digestOutPaths({ tenantIds: [null], forDate: '2026-11-02', outFile: 'data/digests-preview.html', serveDir })).not.toThrow();
  });
});

describe('D122 (4): ops footer spend includes scenario_writer, incl 18% GST at ₹95/$', () => {
  it('shows the day total, the scenario part and the basis', async () => {
    const d = buildDigest({ forDate: '2026-11-02', now: NOW, signals: [], footer: { ...FOOTER, spendInr: 52.3, scenarioInr: 5.8, fx: { usdInr: 95, gst: 0.18 } }, maxCards: 20, cardThreshold: 5 });
    expect(text(await renderEmailHtml(d))).toContain('LLM spend today: ₹52.30 incl 18% GST at ₹95/$ (scenario_writer ₹5.80) of ₹200.00');
  });
});

describe('D122 (5): a capped PPT says which pages were analysed', () => {
  it('pagesAnalysed only when the document is longer than the prompt read', () => {
    expect(pagesAnalysed(62, 50)).toEqual({ sent: 50, of: 62 });
    expect(pagesAnalysed(50, 50)).toBeUndefined();
    expect(pagesAnalysed(null, 50)).toBeUndefined();
    expect(pagesAnalysedText({ sent: 50, of: 62 })).toBe('(pages 1-50 of 62 analysed)');
  });
  it('a card signal carries it to the evidence line (ops and analyst)', async () => {
    const d = buildDigest({ forDate: '2026-11-02', now: NOW, signals: [sig('AAA', 5, { pagesAnalysed: { sent: 50, of: 62 } }), sig('AAA', 4, { ruleId: 'tone_shift' })], footer: FOOTER, maxCards: 20, cardThreshold: 5 });
    expect(d.cards[0]!.signals.find((s) => s.ruleId === 'demand_inflection')!.pagesAnalysed).toEqual({ sent: 50, of: 62 });
    for (const aud of [{}, { audience: 'analyst' as const, stocks: 50 }]) {
      const t = text(await renderEmailHtml(d, aud));
      expect(t).toContain('filing, page 3 (pages 1-50 of 62 analysed)');
      expect(t.match(/pages 1-50 of 62 analysed/g)).toHaveLength(1); // the uncapped signal has none
    }
  });
  it('a checklist section on a 62-page deck read to 50 pages says so', async () => {
    const client = { id: 'c', version: 1, sections: [], questions: [], prompt: { maxInputPages: 50 } } as unknown as ClientPromptSpec;
    const doc = { id: 7, stockId: 1, sha256: 'x', docType: 'INVESTOR_PPT' as const, url: PDF, filedAt: NOW, pages: 62, stock: { name: 'A', nseSymbol: 'A', symbol: 'A' } };
    const repo = { textByPage: async () => [], metrics: async () => [] };
    const s = await clientSection(client, doc, { answers: [] }, repo, Array.from({ length: 62 }, () => ''));
    expect(s.pagesAnalysed).toEqual({ sent: 50, of: 62 });
    const s2 = await clientSection(client, { ...doc, pages: 40 }, { answers: [] }, repo, Array.from({ length: 40 }, () => ''));
    expect(s2.pagesAnalysed).toBeUndefined();
  });
});

describe('D122 (6): one stale count per tenant (email, log and the digest row)', () => {
  it('the row keeps each tenant\'s own stale count; the top-level count is the union of the tenants\' lists', () => {
    const out = buildTenantDigests({ tenants, stocks, forDate: '2026-11-02', now: NOW, signals: [], footer: FOOTER, maxCards: 20, cardThreshold: 5 });
    const row = digestRow(out, FOOTER);
    expect(out.map((d) => d.digest.footer.staleStocks.length)).toEqual([1, 1]);
    const t = row.footer.tenants as Record<string, { staleStocks: number }>;
    expect([t['analyst-bfsi-01']!.staleStocks, t.milind!.staleStocks]).toEqual([1, 1]);
    expect(row.footer.staleStocks).toBe(2); // S30 is on no watchlist: not counted anywhere a reader sees
  });
});

describe('D122 (7): broken-structure PDFs', () => {
  const pages = ['Alpha page one text', 'Beta page two text', 'Gamma page three text'];
  const brokenRoot = () => new TextEncoder().encode(new TextDecoder().decode(makePdf(pages)).replace('/Root 1 0 R', '/Root 99 0 R'));
  it('a complete PDF with an invalid Root reference is read by rebuilding the page tree', async () => {
    const ex = await extractPdf(brokenRoot(), 'RESULTS');
    expect(ex.textByPage.map((t) => t.trim())).toEqual(pages);
    expect(ex.recovery).toEqual({ method: 'page-tree-rebuild', pages: 3 });
  });
  it('a truncated download (no %%EOF at the end) fails with an honest reason, not a parser message', async () => {
    const full = makePdf(pages);
    const cut = full.slice(0, Math.floor(full.length * 0.8));
    expect(isTruncatedPdf(cut)).toBe(true);
    expect(isTruncatedPdf(full)).toBe(false);
    await expect(extractPdf(cut, 'RESULTS')).rejects.toThrow(/^truncated download: \d+ bytes, no %%EOF at the end; \d+ page object\(s\) readable; re-fetch needed$/);
  });
  it('retryFailed: only documents that failed extraction (no extraction row) go back through extract; no analysis', async () => {
    const blobs = new Map<string, Uint8Array>([['p/a', brokenRoot()], ['p/b', makePdf(['x'])]]);
    const store = { get: async (p: string) => blobs.get(p)!, put: async (_s: string, b: Uint8Array) => (blobs.set('t', b), { path: 't', written: b.length }), exists: async () => true };
    const repo = new MemoryExtractRepo();
    repo.add({ docType: 'RESULTS', sha256: 'a', blobPath: 'p/a', status: 'failed' }); // extraction failed earlier
    repo.add({ docType: 'RESULTS', sha256: 'b', blobPath: 'p/b', status: 'failed' });
    repo.rows[1]!.extraction = { textRef: 'old', sections: null, needsOcr: false, confidence: 1 }; // failed in analyse: not touched
    const r = await runExtract({ repo, extractor: new PdfExtractor(store as never), blobs: store as never, retryFailed: true, log: () => {} });
    expect(r.retried).toBe(1);
    expect(repo.rows.map((x) => x.status)).toEqual(['extracted', 'failed']);
    expect(repo.rows[0]!.pages).toBe(3);
  });
});
