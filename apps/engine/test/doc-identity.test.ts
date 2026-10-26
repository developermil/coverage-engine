import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { firstPageIds, stockMismatch } from '../src/signals/doc-identity.ts';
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
    expect(stockMismatch('ISIN: INE721A07RX1 (NCD)', SHRIRAMFIN)).toBeNull();
    expect(stockMismatch('ISIN: INE414G07HM4', SHRIRAMFIN)).toMatch(/^stock_mismatch: page 1 has ISIN INE414G07HM4/);
  });

  it('one matching code among several is enough (equity + debt scrip codes)', () => {
    expect(stockMismatch('Scrip Code: 511218\nScrip Code (debt): 974321\nSymbol: SHRIRAMFIN', SHRIRAMFIN)).toBeNull();
  });

  it('no identifiers on page 1 (deck cover, logo image) is not a mismatch', () => {
    expect(stockMismatch('Investor Presentation\nQ2 FY27', SHRIRAMFIN)).toBeNull();
    expect(stockMismatch('', SHRIRAMFIN)).toBeNull();
  });

  it('signals stage: a mismatched document is flagged and its qual signals are skipped', async () => {
    const repo = new MemorySignalsRepo();
    repo.stocks.push({ id: 1, label: 'MUTHOOTFIN' });
    const quote = 'Appointed Mr. Panakala Raju M as a Chief Software Officer of the Company';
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
