import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { firstPageIds, isCompanyIsin, stockMismatch } from '../src/signals/doc-identity.ts';
import { loadSignalsConfig } from '../src/signals/pat-surprise.ts';
import { MemorySignalsRepo } from '../src/stages/memory-signals-repo.ts';
import { runSignals } from '../src/stages/signals.ts';

// Real page 1 of NSE seq 106826252 (ce_b27 doc #156, `Mathew_23102026143441_OutcomeofBoardMeetingOct23.pdf`):
// "Mathew_" is the NSE uploader prefix, the letter itself is Shriram Finance's.
const SHRIRAM_P1 = readFileSync(new URL('./fixtures/docstock/shriramfin-nse-106826252-p1.txt', import.meta.url), 'utf8');
const SHRIRAMFIN = { nseSymbol: 'SHRIRAMFIN', bseCode: '511218', isin: 'INE721A01047' };
const MUTHOOTFIN = { nseSymbol: 'MUTHOOTFIN', bseCode: '533398', isin: 'INE414G01012' };

describe('document ↔ stock guard (first-page identifiers)', () => {
  it('reads the scrip code and NSE symbol of the real Shriram letter', () => {
    expect(firstPageIds(SHRIRAM_P1)).toEqual({ bseCodes: ['511218'], nseSymbols: ['SHRIRAMFIN'], isins: [] });
  });

  it('the real Shriram letter matches SHRIRAMFIN (the Mathew_ file name is not checked)', () => {
    expect(stockMismatch(SHRIRAM_P1, SHRIRAMFIN)).toBeNull();
  });

  it('the same letter stored under another stock is a mismatch naming both codes', () => {
    expect(stockMismatch(SHRIRAM_P1, MUTHOOTFIN)).toBe('stock_mismatch: page 1 has BSE 511218 (stock 533398); NSE SHRIRAMFIN (stock MUTHOOTFIN)');
  });

  it('ISINs match on the issuer (an NCD ISIN of the same company is not a mismatch)', () => {
    expect(stockMismatch('ISIN: INE721A07RX6 (NCD)', SHRIRAMFIN)).toBeNull();
    expect(stockMismatch('ISIN: INE414G07HM9', SHRIRAMFIN)).toMatch(/^stock_mismatch: page 1 has ISIN INE414G07HM9/);
  });

  it('one matching code among several is enough (equity + debt scrip codes)', () => {
    expect(stockMismatch('Scrip Code: 511218\nScrip Code (debt): 974321\nSymbol: SHRIRAMFIN', SHRIRAMFIN)).toBeNull();
  });

  it('no identifiers on page 1 (deck cover, logo image) is not a mismatch', () => {
    expect(stockMismatch('Investor Presentation\nQ2 FY27', SHRIRAMFIN)).toBeNull();
    expect(stockMismatch('', SHRIRAMFIN)).toBeNull();
  });

  describe('D88: false positives seen on ce_nse26 (real page-1 text)', () => {
    const p1 = (name: string) => readFileSync(new URL(`./fixtures/docstock/${name}-p1.txt`, import.meta.url), 'utf8');

    it('ISINs are INE + a valid check digit (SEBI registration numbers are not ISINs; INP000001546 and INH000000164 pass the check digit by chance)', () => {
      expect(isCompanyIsin('INE732I01021')).toBe(true); // ANGELONE equity
      expect(isCompanyIsin('INE721A07RX6')).toBe(true); // SHRIRAMFIN NCD
      expect(isCompanyIsin('INE732I01022')).toBe(false);
      expect(isCompanyIsin('US0378331005')).toBe(false); // a valid ISIN, but not an Indian company's (INE)
      for (const reg of ['INZ000161534', 'INP000001546', 'INH000000164', 'INA000008172', 'INHO00000412']) expect(isCompanyIsin(reg)).toBe(false);
    });

    it('ANGELONE: broker / PMS / RA / IA registration numbers are not read as ISINs', () => {
      const ANGELONE = { nseSymbol: 'ANGELONE', bseCode: '543235', isin: 'INE732I01021' };
      expect(firstPageIds(p1('angelone-nse-106823195'))).toEqual({ bseCodes: ['543235'], nseSymbols: ['ANGELONE'], isins: [] });
      expect(stockMismatch(p1('angelone-nse-106823195'), ANGELONE)).toBeNull();
    });

    it('MOTILALOFS: the OCR-damaged research-analyst number INHO00000412 is not an ISIN', () => {
      const MOTILALOFS = { nseSymbol: 'MOTILALOFS', bseCode: '532892', isin: 'INE338I01027' };
      expect(firstPageIds(p1('motilalofs-nse-106708114')).isins).toEqual([]);
      expect(stockMismatch(p1('motilalofs-nse-106708114'), MOTILALOFS)).toBeNull();
    });

    it('UNIONBANK: the series suffix of `UNIONBANK-EQ` is stripped', () => {
      const UNIONBANK = { nseSymbol: 'UNIONBANK', bseCode: '532477', isin: 'INE692A01016' };
      expect(firstPageIds(p1('unionbank-nse-106821771')).nseSymbols).toEqual(['UNIONBANK']);
      expect(stockMismatch(p1('unionbank-nse-106821771'), UNIONBANK)).toBeNull();
      expect(firstPageIds('Symbol: BAJAJ-AUTO\nSymbol: XYZ-BE').nseSymbols).toEqual(['BAJAJ-AUTO', 'XYZ']); // only series suffixes
    });

    it('KOTAKBANK: a scrip code on the line after "Code:" is read, so the India INX code 500082 is not the only one', () => {
      const KOTAKBANK = { nseSymbol: 'KOTAKBANK', bseCode: '500247', isin: 'INE237A01036' };
      expect(firstPageIds(p1('kotakbank-nse-106827454')).bseCodes).toEqual(['500247', '500082']);
      expect(stockMismatch(p1('kotakbank-nse-106827454'), KOTAKBANK)).toBeNull();
    });
  });

  it('signals stage: a document flagged by an older check that now passes has its stock_mismatch error cleared (D88)', async () => {
    const repo = new MemorySignalsRepo();
    repo.stocks.push({ id: 3, label: 'ANGELONE' });
    const page1 = readFileSync(new URL('./fixtures/docstock/angelone-nse-106823195-p1.txt', import.meta.url), 'utf8');
    const quote = 'enclosed herewith the transcript of the said earnings call';
    const qual = [{ type: 'tone_shift', direction: 'neutral', severity: 1, summary: 'transcript filed', evidence_page: 1, evidence_quote: quote }];
    const ANGELONE = { nseSymbol: 'ANGELONE', bseCode: '543235', isin: 'INE732I01021' };
    repo.analyses.push({ analysisId: 9, stockId: 3, docId: 206, docSha256: 'aa', url: 'https://x/a.pdf', output: { qual_signals: qual }, pages: [page1], stock: ANGELONE });
    repo.docErrors.set(206, 'stock_mismatch: page 1 has ISIN INZ000161534/INP000001546/INH000000164/INA000008172 (stock INE732I01021)');
    repo.docErrors.set(207, 'fetch: 404'); // another error is never touched
    const r = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    expect([r.inserted, r.flaggedDocs, r.unflaggedDocs]).toEqual([1, 0, 1]);
    expect([...repo.docErrors]).toEqual([[207, 'fetch: 404']]);
  });

  it('signals stage: a mismatched document is flagged and its qual signals are skipped', async () => {
    const repo = new MemorySignalsRepo();
    repo.stocks.push({ id: 1, label: 'MUTHOOTFIN' });
    const quote = 'Appointed Mr. Panakala Raju M as a Chief Executive Officer of the Company'; // a CEO: D102 R3 drops a CSO appointment
    const qual = [{ type: 'mgmt_change', direction: 'neutral', severity: 2, summary: 'new CSO', evidence_page: 1, evidence_quote: quote }];
    const pages = [`${SHRIRAM_P1}\n5. ${quote} (Senior`];
    repo.analyses.push({ analysisId: 1, stockId: 1, docId: 156, docSha256: 'ss', url: 'https://x/Mathew.pdf', output: { qual_signals: qual }, pages, stock: MUTHOOTFIN });
    const logs: string[] = [];
    const r = await runSignals({ repo, config: loadSignalsConfig(), log: (m) => logs.push(m) });
    expect([r.qual, r.inserted, r.flaggedDocs]).toEqual([0, 0, 1]);
    expect(repo.flagged).toEqual([{ docId: 156, reason: 'stock_mismatch: page 1 has BSE 511218 (stock 533398); NSE SHRIRAMFIN (stock MUTHOOTFIN)' }]);
    expect(logs.some((l) => /doc 156: stock_mismatch/.test(l))).toBe(true);

    // the same letter under the right stock keeps its signal
    const ok = new MemorySignalsRepo();
    ok.stocks.push({ id: 2, label: 'SHRIRAMFIN' });
    ok.analyses.push({ analysisId: 2, stockId: 2, docId: 156, docSha256: 'ss', url: 'https://x/Mathew.pdf', output: { qual_signals: qual }, pages, stock: SHRIRAMFIN });
    const r2 = await runSignals({ repo: ok, config: loadSignalsConfig(), log: () => {} });
    expect([r2.qual, r2.inserted, r2.flaggedDocs]).toEqual([1, 1, 0]);
    expect(ok.flagged).toEqual([]);
  });
});
