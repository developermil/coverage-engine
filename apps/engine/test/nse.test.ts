import { describe, expect, it } from 'vitest';
import { PoliteClient } from '../src/sources/http.ts';
import { NseRefusedError, type NseRow, NseSource, nseTime } from '../src/sources/nse.ts';
import type { Stock } from '../src/sources/types.ts';

const ist = (s: string) => new Date(`${s}+05:30`);
const stock = (id: number, nseSymbol: string, isin: string): Stock => ({ id, nseSymbol, bseCode: String(500000 + id), isin, name: nseSymbol, active: true });
const HDFCBANK = stock(1, 'HDFCBANK', 'INE040A01034');
const BPCL = stock(2, 'BPCL', 'INE029A01011');
const UA = 'coverage-engine/0.1 (equity research filings monitor; <=0.5 req/s)';

// Shape of api/corporate-announcements rows as NSE sent them in the 2026-10-24 probe (fields trimmed to the ones read).
const row = (p: Partial<NseRow> & { symbol: string; at: string }): NseRow => {
  const [d, t] = p.at.split('T') as [string, string];
  const [y, m, dd] = d.split('-');
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1];
  return {
    desc: 'Outcome of Board Meeting', attchmntText: `${p.symbol} has informed the Exchange about outcome of board meeting`,
    attchmntFile: `https://nsearchives.nseindia.com/corporate/${p.symbol}_${p.seq_id}.pdf`, sm_isin: null, sm_name: p.symbol,
    an_dt: `${dd}-${mon}-${y} ${t}`, sort_date: `${d} ${t}`, seq_id: '1', ...p,
  };
};
const DAY23 = [
  row({ symbol: 'BPCL', at: '2026-10-23T23:32:41', seq_id: '106827243', desc: 'Analysts/Institutional Investor Meet/Con. Call Updates', attchmntText: 'Bharat Petroleum Corporation Limited has informed the Exchange about Presentation', sm_isin: 'INE029A01011' }),
  row({ symbol: 'SHRIPISTON', at: '2026-10-23T23:53:32', seq_id: '106827250', desc: 'Shareholders meeting' }),
  row({ symbol: 'HDFCBANK', at: '2026-10-23T17:10:00', seq_id: '106820001', desc: 'Financial Result Updates', attchmntText: 'HDFC Bank Limited has informed the Exchange about Financial Results for the quarter ended September 30, 2026' }),
  row({ symbol: 'HDFCBANK', at: '2026-10-23T12:00:00', seq_id: '106810000', attchmntFile: '-' }),
  row({ symbol: 'RENAMED', at: '2026-10-23T11:00:00', seq_id: '106800000', sm_isin: 'INE040A01034', desc: 'General Updates' }), // ISIN match
];

function client(responder: (url: string, n: number) => Response) {
  let now = 0;
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const logs: string[] = [];
  const http = new PoliteClient({
    userAgent: UA, minIntervalMs: 5000, retries: 0, backoffMs: 1000, cookies: true,
    cooldown: { hosts: ['www.nseindia.com', 'nsearchives.nseindia.com'], ms: 15 * 60_000, maxPerRun: 2 },
    log: (m) => logs.push(m),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    fetch: async (input, init) => {
      calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return responder(String(input), calls.length);
    },
  });
  return { http, calls, logs };
}
const home = () => new Response('<html>nse</html>', { headers: [['set-cookie', 'nsit=abc; Path=/; HttpOnly'], ['set-cookie', 'bm_sv=xyz; Domain=.nseindia.com']] });
const denied = () => new Response('<HTML><TITLE>Access Denied</TITLE>Reference&#32;&#35;18&#46;1</HTML>', { status: 403 });
const api = (rows: NseRow[]) => (url: string) => (url.includes('/api/') ? new Response(JSON.stringify(rows)) : home());

describe('NSE FilingSource (B-19, D25)', () => {
  it('warms up on the homepage once, then calls the API with its cookies and the honest User-Agent', async () => {
    const h = client(api(DAY23.filter((r) => r.symbol === 'HDFCBANK')));
    const nse = new NseSource(h.http);
    const refs = await nse.listFilings(HDFCBANK, ist('2026-10-01T00:00:00'), ist('2026-10-24T12:00:00'));
    await nse.listFilings(HDFCBANK, ist('2026-10-01T00:00:00'), ist('2026-10-24T12:00:00'));
    expect(h.calls.map((c) => c.url.split('?')[0])).toEqual(['https://www.nseindia.com/', 'https://www.nseindia.com/api/corporate-announcements', 'https://www.nseindia.com/api/corporate-announcements']);
    expect(new URL(h.calls[1]!.url).searchParams.toString()).toBe('index=equities&symbol=HDFCBANK&from_date=01-10-2026&to_date=24-10-2026');
    for (const c of h.calls) expect(c.headers['User-Agent']).toBe(UA);
    expect(h.calls[0]!.headers.Cookie).toBeUndefined();
    expect(h.calls[1]!.headers.Cookie).toBe('nsit=abc; bm_sv=xyz');
    expect(h.http.cookieNames()).toEqual(['nsit', 'bm_sv']);
    expect(refs).toEqual([
      {
        source: 'nse', sourceId: '106820001', stockId: 1, docType: 'RESULTS', url: 'https://nsearchives.nseindia.com/corporate/HDFCBANK_106820001.pdf',
        title: 'HDFC Bank Limited has informed the Exchange about Financial Results for the quarter ended September 30, 2026', filedAt: ist('2026-10-23T17:10:00'),
      },
    ]); // the row without an attachment ("-") is dropped
  });

  it('a 403 on warm-up is the D25 stop: NseRefusedError, 1 request, no cool-down', async () => {
    const h = client(() => denied());
    const err = await new NseSource(h.http).listFilings(HDFCBANK, ist('2026-10-01T00:00:00')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NseRefusedError);
    expect((err as Error).message).toMatch(/refused the honest User-Agent on warm-up.*403/);
    expect(h.calls).toHaveLength(1);
    expect(h.logs).toEqual([]);
  });

  it('a 401/403 on the first API call is the D25 stop too; later 403s cool down like BSE', async () => {
    const h = client((url) => (url.includes('/api/') ? new Response('', { status: 401 }) : home()));
    await expect(new NseSource(h.http).listFilings(HDFCBANK, ist('2026-10-01T00:00:00'))).rejects.toThrow(/first API call/);
    expect(h.calls).toHaveLength(2);

    const h2 = client((url, n) => (n === 3 ? denied() : api(DAY23)(url)));
    const nse = new NseSource(h2.http);
    await nse.listFilings(HDFCBANK, ist('2026-10-01T00:00:00'));
    await nse.listFilings(HDFCBANK, ist('2026-10-01T00:00:00'));
    expect(h2.logs[0]).toMatch(/cool-down 1\/2 start www\.nseindia\.com/);
    expect(h2.calls).toHaveLength(4);
  });

  it('market-wide: one request per IST day for all companies, kept to the watchlist by symbol, else ISIN', async () => {
    const h = client((url) => {
      if (!url.includes('/api/')) return home();
      const q = new URL(url).searchParams;
      expect(q.has('symbol')).toBe(false);
      return new Response(JSON.stringify(q.get('from_date') === '23-10-2026' ? DAY23 : []));
    });
    const r = await new NseSource(h.http).listMarketFilings([HDFCBANK, BPCL], [{ day: '20261024', stopAt: null }, { day: '20261023', stopAt: { at: ist('2026-10-23T12:00:00'), id: 'x' } }], { maxPages: 10, overlapMs: 0 });
    expect(h.calls.slice(1).map((c) => new URL(c.url).searchParams.get('to_date'))).toEqual(['24-10-2026', '23-10-2026']);
    expect(r).toMatchObject({ pages: 2, rowsSeen: 5, pending: [] });
    expect(r.days).toEqual([
      { day: '20261024', pages: 1, rowCount: 0, empty: true, complete: true, newest: null },
      { day: '20261023', pages: 1, rowCount: 5, empty: false, complete: true, newest: { at: ist('2026-10-23T23:53:32'), id: '106827250' } },
    ]);
    expect(r.refs.map((x) => [x.sourceId, x.stockId, x.docType])).toEqual([
      ['106827243', 2, 'INVESTOR_PPT'],
      ['106820001', 1, 'RESULTS'],
      ['106800000', 1, 'OTHER'],
    ]);
  });

  it('market-wide: the budget leaves days pending; a failed day keeps the refs already read and stops', async () => {
    const h = client(api(DAY23));
    const r = await new NseSource(h.http).listMarketFilings([HDFCBANK], [{ day: '20261023', stopAt: null }, { day: '20261022', stopAt: null }], { maxPages: 1, overlapMs: 0 });
    expect(r.pending).toEqual(['20261022']);

    const h2 = client((url, n) => (n === 3 ? new Response('', { status: 404 }) : api(DAY23)(url)));
    const r2 = await new NseSource(h2.http).listMarketFilings([HDFCBANK], [{ day: '20261023', stopAt: null }, { day: '20261022', stopAt: null }, { day: '20261021', stopAt: null }], { maxPages: 10, overlapMs: 0 });
    expect(r2.error).toMatch(/HTTP 404/);
    expect(r2.pending).toEqual(['20261022', '20261021']);
    expect(r2.refs.map((x) => x.sourceId)).toEqual(['106820001', '106800000']);
  });

  it('reads IST time from sort_date, else an_dt', () => {
    expect(nseTime({ sort_date: '2026-10-23 18:01:05' })).toEqual(ist('2026-10-23T18:01:05'));
    expect(nseTime({ an_dt: '23-Oct-2026 18:01:05' })).toEqual(ist('2026-10-23T18:01:05'));
    expect(nseTime({ an_dt: 'bad' })).toBeNull();
  });
});
