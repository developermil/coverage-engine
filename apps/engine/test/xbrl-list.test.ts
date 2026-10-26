import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BseSource, parseXbrlList } from '../src/sources/bse.ts';
import { PoliteClient } from '../src/sources/http.ts';
import { parseResultsXbrl } from '../src/xbrl/parse.ts';

// Corp_FinanceResult_ng_new for HUL (500696), recorded 2026-10-23 (first 24 rows).
const json = JSON.parse(readFileSync(new URL('./fixtures/bse/xbrl-list-500696-20261023.json', import.meta.url), 'utf8')) as unknown;
// The same list for IDFCFIRSTB (539437), recorded 2026-10-25 (B-07b probe, all 71 rows).
const bank = JSON.parse(readFileSync(new URL('./fixtures/bse/xbrl-list-539437-20261025.json', import.meta.url), 'utf8')) as unknown;
const BANK_HTML = readFileSync(new URL('./fixtures/xbrl/bfsi/idfcfirstb-2026-09-30-bse-ifbanking.html', import.meta.url), 'utf8');

describe('BSE results XBRL list (B-09 backfill)', () => {
  const qs = parseXbrlList(json);

  it('one row per quarter (Q codes only), newest first', () => {
    expect(qs.slice(0, 5).map((q) => q.periodEnd)).toEqual(['2026-06-30', '2026-03-31', '2025-12-31', '2025-09-30', '2025-06-30']);
    expect(new Set(qs.map((q) => q.periodEnd)).size).toBe(qs.length);
  });

  it('consolidated file, Integrated Filing names mapped to the IFIndAs .xml that B-07 parses', () => {
    // same URL as the committed fixture hindunilvr-q4fy26-consolidated.xml
    expect(qs[1]!.url).toBe('https://www.bseindia.com/XBRLFILES/IFIndasDuplicateUploadDocument/Integrated_Finance_Ind_As_500696_30042026090629_IFIndAs.xml');
    expect(qs[0]!.filedAt.toISOString()).toBe('2026-07-28T14:10:21.000Z');
    // Q1 FY27 has no .xml on BSE (404); the inline-XBRL .html is the fallback
    expect(qs[0]!.ixbrlUrl).toBe('https://www.bseindia.com/XBRLFILES/IFIndasDuplicateUploadDocument/Integrated_Finance_Ind_As_500696_28072026074202_IFIndAs.html');
  });
});

describe('BSE bank / insurer Integrated Filing names (B-07b, D57)', () => {
  const qs = parseXbrlList(bank);
  const HTML = 'https://www.bseindia.com/XBRLFILES/IFBankingDuplicateUploadDocument/IFBanking_539437_24102026174745_IFBanking.html';

  it('IFBanking: the FourOne .xml (404 live) and the viewer name both map to the inline-XBRL .html, fetched directly', () => {
    const q2 = qs.find((q) => q.periodEnd === '2026-09-30')!;
    expect(q2.url).toBe(HTML);
    expect(q2.ixbrlUrl).toBeNull();
    expect(qs.find((q) => q.periodEnd === '2026-06-30')!.url).toBe(
      'https://www.bseindia.com/XBRLFILES/IFBankingDuplicateUploadDocument/IFBanking_539437_2572026163332_IFBanking.html',
    );
  });

  it('IFLI (insurer) FourOne .xml maps to the IFLIDuplicateUploadDocument .html that answered 200 (SBILIFE, 25 Oct)', () => {
    const [q] = parseXbrlList({
      Table: [{ quarter_code: 'JQ2026-2027', Fld_CreateDate: '2026-07-24T16:52:51', XMLName: null, Consol_XMLName: 'FourOneUploadDocument/IFLI_540719_2472026165251.xml' }],
    });
    expect(q!.url).toBe('https://www.bseindia.com/XBRLFILES/IFLIDuplicateUploadDocument/IFLI_540719_2472026165251_IFLI.html');
  });

  it('IFNBFC: the list name whose .xml answered 404 (SBFC 543959, 25 Oct, job_run 18) maps to its .html, fetched directly (D66)', () => {
    const [q] = parseXbrlList({
      Table: [{ quarter_code: 'SQ2026-2027', Fld_CreateDate: '2026-10-24T05:07:35', XMLName: 'IFNBFCDuplicateUploadDocument/Integrated_Finance_NBFC543959_24102026050735_IFNBFC.xml', Consol_XMLName: null }],
    });
    expect(q!.url).toBe('https://www.bseindia.com/XBRLFILES/IFNBFCDuplicateUploadDocument/Integrated_Finance_NBFC543959_24102026050735_IFNBFC.html');
    expect(q!.ixbrlUrl).toBeNull();
    const [h] = parseXbrlList({
      Table: [{ quarter_code: 'SQ2026-2027', Fld_CreateDate: '2026-10-24T05:07:35', XMLName: 'IFNBFCDuplicateUploadDocument/Integrated_Finance_NBFC543959_24102026050735_IFNBFC.html', Consol_XMLName: null }],
    });
    expect(h!.url).toBe(q!.url);
  });

  it('a quarter with both names keeps the standalone XMLName (same .html rule) next to the consolidated one (D51, D58)', () => {
    const q2 = qs.find((q) => q.periodEnd === '2026-09-30')!;
    expect(q2.standalone).toEqual({
      url: 'https://www.bseindia.com/XBRLFILES/IFBankingDuplicateUploadDocument/IFBanking_539437_24102026183812_IFBanking.html',
      ixbrlUrl: null,
    });
    const [only] = parseXbrlList({
      Table: [{ quarter_code: 'JQ2026-2027', Fld_CreateDate: '2026-07-24T16:52:51', XMLName: null, Consol_XMLName: 'FourOneUploadDocument/IFLI_540719_2472026165251.xml' }],
    });
    expect(only!.standalone).toBeNull();
  });

  it('pre-Integrated Banking_ names keep their .xml', () => {
    const old = qs.find((q) => q.url.includes('FourOneUploadDocument/Banking_'));
    expect(old?.url).toMatch(/\.xml$/);
  });

  it('downloadXbrl on an .html URL: 1 request, converted to an instance that parses as a bank', async () => {
    const urls: string[] = [];
    const http = new PoliteClient({
      userAgent: 'coverage-engine/test',
      minIntervalMs: 0,
      retries: 0,
      backoffMs: 0,
      sleep: async () => {},
      fetch: async (input) => {
        urls.push(String(input));
        return new Response(BANK_HTML);
      },
    });
    const xml = await new BseSource(http).downloadXbrl({ url: HTML, ixbrlUrl: null });
    expect(urls).toEqual([HTML]);
    const r = parseResultsXbrl(xml);
    expect(r.kind === 'results' && [r.sector, r.periodEnd, r.metrics.pat_owners?.value]).toEqual(['bank', '2026-09-30', 10_491_700_000]);
  });
});

describe('night 26 Oct 404s: list names the mapping missed (saved lists data/backfill/lists/20261027)', () => {
  const one = (name: string) => parseXbrlList({ Table: [{ quarter_code: 'SQ2026-2027', Fld_CreateDate: '2026-10-16T19:34:00', XMLName: null, Consol_XMLName: name }] })[0]!;

  it('IFLI viewer name ending .xml (SBILIFE, 6 quarters 404) maps to the .html D57 fetched at 200', () => {
    expect(one('IFLIDuplicateUploadDocument/IFLI_540719_2472026165251_IFLI.xml').url).toBe(
      'https://www.bseindia.com/XBRLFILES/IFLIDuplicateUploadDocument/IFLI_540719_2472026165251_IFLI.html',
    );
  });

  it('IFGI (non-life insurer, ICICIGI) maps like IFBanking/IFLI: both name forms to the IFGI .html', () => {
    const html = 'https://www.bseindia.com/XBRLFILES/IFGIDuplicateUploadDocument/IFGI_540716_1610202619340_IFGI.html';
    expect(one('IFGIDuplicateUploadDocument/IFGI_540716_1610202619340_IFGI.xml')).toMatchObject({ url: html, ixbrlUrl: null });
    expect(one('IFGIDuplicateUploadDocument/IFGI_540716_1610202619340_IFGI.html').url).toBe(html);
    expect(one('FourOneUploadDocument/IFGI_540716_1610202619340.xml').url).toBe(html);
  });
});
