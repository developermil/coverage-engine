import { describe, expect, it } from 'vitest';
import { PoliteClient } from '../src/sources/http.ts';
import { NseSource } from '../src/sources/nse.ts';

// B-07c network step (option a): NSE all-company financial-results list → XBRL links on nsearchives. The row shape below is
// the expected one; the real response is saved by scripts/fixtures-bfsi.ts and the script stops if it has no XBRL links.

const UA = 'coverage-engine/0.1 (equity research filings monitor; <=0.5 req/s)';
const ROWS = [
  { symbol: 'HDFCBANK', companyName: 'HDFC Bank Limited', consolidated: 'Non-Consolidated', toDate: '30-Sep-2026', fromDate: '01-Jul-2026', filingDate: '18-Oct-2026 16:45', seqNumber: '1001', xbrl: 'https://nsearchives.nseindia.com/corporate/xbrl/BANKING_1001.xml' },
  { symbol: 'HDFCBANK', companyName: 'HDFC Bank Limited', consolidated: 'Consolidated', toDate: '30-Sep-2026', fromDate: '01-Jul-2026', filingDate: '18-Oct-2026 16:50', seqNumber: '1002', xbrl: 'https://nsearchives.nseindia.com/corporate/xbrl/BANKING_1002.xml' },
  { symbol: 'XYZ', consolidated: 'Consolidated', toDate: '30-Sep-2026', filingDate: '18-Oct-2026 10:00', seqNumber: '9', xbrl: '-' },
];
const XML = '<?xml version="1.0"?><xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance"></xbrli:xbrl>';

function client(responder: (url: string) => Response) {
  const calls: string[] = [];
  const http = new PoliteClient({
    userAgent: UA, minIntervalMs: 0, retries: 0, backoffMs: 0, cookies: true, sleep: async () => {},
    fetch: async (input) => {
      calls.push(String(input));
      return responder(String(input));
    },
  });
  return { http, calls };
}
const home = () => new Response('<html>nse</html>', { headers: [['set-cookie', 'nsit=abc']] });

describe('NSE financial results list (B-07c)', () => {
  it('one warm-up + one list call; rows without an nsearchives XBRL link are dropped', async () => {
    const h = client((u) => (u.includes('/api/') ? new Response(JSON.stringify(ROWS)) : home()));
    const rs = await new NseSource(h.http).financialResults();
    expect(h.calls).toEqual(['https://www.nseindia.com/', 'https://www.nseindia.com/api/corporates-financial-results?index=equities&period=Quarterly']);
    expect(rs).toEqual([
      { symbol: 'HDFCBANK', consolidated: false, periodEnd: '2026-09-30', filedAt: new Date('2026-10-18T16:45:00+05:30'), xbrlUrl: 'https://nsearchives.nseindia.com/corporate/xbrl/BANKING_1001.xml' },
      { symbol: 'HDFCBANK', consolidated: true, periodEnd: '2026-09-30', filedAt: new Date('2026-10-18T16:50:00+05:30'), xbrlUrl: 'https://nsearchives.nseindia.com/corporate/xbrl/BANKING_1002.xml' },
    ]);
  });

  it('downloadXbrl returns the instance text and rejects a non-XBRL body', async () => {
    const h = client((u) => (u.endsWith('ok.xml') ? new Response(XML) : u.endsWith('bad.xml') ? new Response('<html>no</html>') : home()));
    const nse = new NseSource(h.http);
    expect(await nse.downloadXbrl('https://nsearchives.nseindia.com/corporate/xbrl/ok.xml')).toBe(XML);
    await expect(nse.downloadXbrl('https://nsearchives.nseindia.com/corporate/xbrl/bad.xml')).rejects.toThrow(/not an XBRL instance/);
    await expect(nse.downloadXbrl('https://example.com/x.xml')).rejects.toThrow(/not an nsearchives URL/);
    expect(h.calls).toHaveLength(3); // warm-up + 2 downloads; the foreign URL is never requested
  });
});
