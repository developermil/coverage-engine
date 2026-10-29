import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { callQuarter, irPageUrl, irTranscriptPdf } from '../src/extract/ir-page.ts';

// D106: one company IR page fetched (S38 fixture: IndusInd's investor landing page, fetched once through PoliteLinkFetcher
// on 29 Oct 2026; www.indusind.com redirected to www.indusind.bank.in), then at most one transcript PDF taken from it.
const INDUSIND = readFileSync(new URL('./fixtures/links/indusind-investor-landing-20261029.html', import.meta.url), 'utf8');
const PAGE = 'https://www.indusind.com/in/en/investors/investor-landing.html';
const FINAL = 'https://www.indusind.bank.in/in/en/investors/investor-landing.html';
const FILED = new Date('2026-10-27T11:26:00+05:30'); // INDUSINDBK #2689

describe('D106 company IR page → the one transcript PDF of the call', () => {
  it('the call quarter is the last quarter ended before the filing (Indian FY)', () => {
    expect(callQuarter(FILED)).toEqual({ q: 2, fy: 27 });
    expect(callQuarter(new Date('2026-07-23T10:00:00+05:30'))).toEqual({ q: 1, fy: 27 });
    expect(callQuarter(new Date('2027-01-20T10:00:00+05:30'))).toEqual({ q: 3, fy: 27 });
    expect(callQuarter(new Date('2026-04-24T10:00:00+05:30'))).toEqual({ q: 4, fy: 26 });
  });

  it('the page to fetch: a company URL with a path, not a bare host and not cut by the layout; PDFs and exchanges never', () => {
    expect(irPageUrl(['www.indusind.bank.in', PAGE])).toBe(PAGE);
    expect(irPageUrl(['www.rbl.bank.in', 'https://www.rbl.bank.in/investor-', 'http://www.rbl.bank.in/', 'https://www.rbl.bank.in/investor-relations/disclosures-regulation-46/financial-highlights']))
      .toBe('https://www.rbl.bank.in/investor-relations/disclosures-regulation-46/financial-highlights');
    expect(irPageUrl(['www.federal.bank.in', 'www.federal.bank.in/financial-result', 'http://www.federal.bank.in/financial-result'])).toBe('https://www.federal.bank.in/financial-result');
    expect(irPageUrl(['https://www.nseindia.com/companies', 'www.abc.in'])).toBeNull();
  });

  it('IndusInd fixture: exactly Analyst-Call-Transcript-Q2FY27.pdf, on the page\'s own host', () => {
    expect(irTranscriptPdf(INDUSIND, FINAL, FILED)).toEqual({
      kind: 'pdf',
      url: 'https://www.indusind.bank.in/content/dam/indusind-corporate/investors/QuarterFinancialResults/FY2026-2027/Quarter2/Analyst-Call-Transcript-Q2FY27.pdf',
    });
  });

  it('the Q1 call (filed 23 Jul) finds the Q1FY27 analyst-call PDF by quarter or date', () => {
    const r = irTranscriptPdf(INDUSIND, FINAL, new Date('2026-07-23T10:00:00+05:30'));
    expect(r).toEqual({ kind: 'pdf', url: 'https://www.indusind.bank.in/content/dam/indusind-corporate/investors/QuarterFinancialResults/FY2026-2027/Quarter1/IndusInd-Bank_Analyst-Call_Q1FY27_20260722.pdf' });
  });

  it('none, or more than one, for the quarter: no PDF (link only with the reason)', () => {
    expect(irTranscriptPdf(INDUSIND, FINAL, new Date('2027-01-25T10:00:00+05:30'))).toEqual({ kind: 'none', reason: 'IR page: no transcript PDF for Q3FY27 on www.indusind.bank.in' });
    const two = '<a href="/a/Transcript-Q2FY27.pdf">x</a><a href="/b/Earnings-Call-Q2-FY27.pdf">y</a>';
    expect(irTranscriptPdf(two, FINAL, FILED)).toMatchObject({ kind: 'none', reason: expect.stringMatching(/^IR page: 2 transcript PDFs for Q2FY27/) });
  });

  it('a PDF on another host, an intimation, or a deck is never taken; the link text counts as a name', () => {
    expect(irTranscriptPdf('<a href="https://cdn.other.com/Transcript-Q2FY27.pdf">t</a>', FINAL, FILED).kind).toBe('none');
    expect(irTranscriptPdf('<a href="/x/Earnings-Call-Intimation-Q2FY27.pdf">t</a>', FINAL, FILED).kind).toBe('none');
    expect(irTranscriptPdf('<a href="/x/doc123.pdf"><span>Transcript of the earnings call Q2 FY27</span></a>', FINAL, FILED))
      .toEqual({ kind: 'pdf', url: 'https://www.indusind.bank.in/x/doc123.pdf' });
  });

  it('a Liferay PDF URL (.pdf/<id>, + for spaces) counts, as in link letters (FEDERALBNK #2658 form)', () => {
    const href = '/documents/10180/1152740829/Earnings+Call+Transcript_Q2FY27.pdf/abc-123?t=1';
    expect(irTranscriptPdf(`<a href="${href}">Download</a>`, 'https://www.federal.bank.in/financial-result', FILED))
      .toEqual({ kind: 'pdf', url: `https://www.federal.bank.in${href}` });
  });
});
