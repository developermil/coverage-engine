import { describe, expect, it } from 'vitest';
import { NseSource, nseClient } from '../src/sources/nse.ts';
import type { Stock } from '../src/sources/types.ts';

// Live: hits nseindia.com through one PoliteClient (0.2 req/s, honest User-Agent; 1 homepage warm-up + 3 API calls).
// Run with `pnpm test:live nse`. A refusal of the honest User-Agent fails with NseRefusedError (D25: stop and ask).
const http = nseClient();
const nse = new NseSource(http);
// Only nseSymbol is sent; the other ids are not used or verified by this test.
const SAMPLES: Stock[] = [
  { id: 1, nseSymbol: 'HDFCBANK', bseCode: '500180', isin: 'INE040A01034', name: 'HDFC Bank Limited', active: true },
  { id: 2, nseSymbol: 'BAJFINANCE', bseCode: '500034', isin: 'INE296A01032', name: 'Bajaj Finance Limited', active: true },
  { id: 3, nseSymbol: 'SBILIFE', bseCode: '540719', isin: 'INE123W01016', name: 'SBI Life Insurance Company Limited', active: true },
];

describe('NSE live (B-19)', () => {
  it('lists ≥ 1 filing for 3 of 3 sample stocks', async () => {
    const since = new Date(Date.now() - 30 * 86_400_000);
    for (const stock of SAMPLES) {
      const refs = await nse.listFilings(stock, since);
      const types = refs.filter((r) => r.docType !== 'OTHER').map((r) => r.docType);
      console.log(`${stock.nseSymbol}: ${refs.length} filings since ${since.toISOString().slice(0, 10)}; non-OTHER: ${types.join(', ') || 'none'}`);
      expect(refs.length).toBeGreaterThanOrEqual(1);
    }
    console.log(`requests www.nseindia.com=${http.requests('www.nseindia.com')} nsearchives.nseindia.com=${http.requests('nsearchives.nseindia.com')}`);
  }, 120_000);
});
