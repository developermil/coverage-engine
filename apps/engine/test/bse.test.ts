import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseWatchlistCsv } from '../src/watchlist/csv.ts';
import { type BseMaster, BseSource, namesMatch, parseBhavcopy, verifyWatchlist, verifyWithLookback } from '../src/sources/bse.ts';
import { HttpError, PoliteClient, type PoliteClientOptions, SourceBlockedError } from '../src/sources/http.ts';

const FIX = new URL('./fixtures/bse/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIX), 'utf8');
const AKAMAI_403 = '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY>Reference&#32;&#35;18&#46;abc</BODY></HTML>';
const INFY = { id: 1, nseSymbol: 'INFY', bseCode: '500209', isin: 'INE009A01021', name: 'Infosys Limited', active: true };

/** Fake clock: sleep advances time instantly and every request is stamped. */
function harness(responder: (url: string, n: number) => Response, extra: Partial<PoliteClientOptions> = {}) {
  let now = 0;
  const calls: { url: string; at: number; headers: Headers }[] = [];
  const sleeps: number[] = [];
  const client = new PoliteClient({
    userAgent: 'coverage-engine/test',
    minIntervalMs: 2000,
    retries: 3,
    backoffMs: 1000,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, at: now, headers: new Headers(init?.headers) });
      return responder(url, calls.length);
    },
    ...extra,
  });
  return { client, calls, sleeps };
}

describe('PoliteClient (B-03)', () => {
  it('spaces requests ≥ 2 s apart (≤ 0.5 req/s), even when fired concurrently', async () => {
    const h = harness(() => new Response('ok'));
    await Promise.all([h.client.get('https://x/1'), h.client.get('https://x/2'), h.client.get('https://x/3')]);
    const at = h.calls.map((c) => c.at);
    expect(at).toHaveLength(3);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(2000);
  });

  it('sends the honest User-Agent', async () => {
    const h = harness(() => new Response('ok'));
    await h.client.get('https://x/1');
    expect(h.calls[0]!.headers.get('user-agent')).toBe('coverage-engine/test');
  });

  it('retries 503 and network errors with growing backoff, then succeeds', async () => {
    const h = harness((_url, n) => {
      if (n === 1) throw new TypeError('fetch failed');
      if (n === 2) return new Response('busy', { status: 503 });
      return new Response('ok');
    });
    expect(new TextDecoder().decode(await h.client.get('https://x/1'))).toBe('ok');
    expect(h.calls).toHaveLength(3);
    // backoff 1000, pacing top-up to the 2 s gap 1000, backoff 2000 (already ≥ 2 s, no top-up)
    expect(h.sleeps).toEqual([1000, 1000, 2000]);
    expect(h.calls.map((c) => c.at)).toEqual([0, 2000, 4000]);
  });

  it('gives up after the retry budget with the last status', async () => {
    const h = harness(() => new Response('busy', { status: 500 }));
    await expect(h.client.get('https://x/1')).rejects.toMatchObject({ status: 500 });
    expect(h.calls).toHaveLength(4);
  });

  it('does not retry an Akamai 403; raises SourceBlockedError', async () => {
    const h = harness(() => new Response(AKAMAI_403, { status: 403 }));
    const err = await h.client.get('https://x/1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceBlockedError);
    expect(err).toBeInstanceOf(HttpError);
    expect(h.calls).toHaveLength(1);
  });
});

describe('BseSource (B-03)', () => {
  const pages = (url: string) => {
    const page = new URL(url).searchParams.get('pageno');
    return new Response(fixture(`ann-500209-p${page}.json`), { headers: { 'content-type': 'application/json' } });
  };

  it('lists filings across pages, maps to FilingRef, skips rows without an attachment', async () => {
    const h = harness(pages);
    const bse = new BseSource(h.client);
    const refs = await bse.listFilings(INFY, new Date('2026-09-20T00:00:00+05:30'));
    expect(h.calls.map((c) => new URL(c.url).searchParams.get('pageno'))).toEqual(['1', '2']);
    const q = new URL(h.calls[0]!.url).searchParams;
    expect([q.get('strScrip'), q.get('strPrevDate')]).toEqual(['500209', '20260920']);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({
      source: 'bse',
      sourceId: 'a1f0c2d4-0001-4b6e-9c11-000000000001',
      stockId: 1,
      docType: 'RESULTS', // category "Result / Financial Results"
      title: 'Infosys Ltd - 500209 - Outcome of Board Meeting',
      url: 'https://www.bseindia.com/xml-data/corpfiling/AttachLive/aaaa0001-1111-2222-3333-444444444444.pdf',
    });
    expect(refs[0]!.filedAt.toISOString()).toBe('2026-10-16T11:12:10.250Z');
    expect(refs[1]!.url).toContain('/AttachHis/');
    expect(h.calls[0]!.headers.get('referer')).toBe('https://www.bseindia.com/');
  });

  it('maps a recorded BSE response (2026-10-20, 500209)', async () => {
    const h = harness(() => new Response(fixture('ann-500209-recorded-20261020.json')));
    const refs = await new BseSource(h.client).listFilings(INFY, new Date('2026-10-01T00:00:00+05:30'));
    expect(h.calls).toHaveLength(1); // ROWCNT 7 = rows on page 1
    expect(refs).toHaveLength(7);
    expect(refs[0]).toMatchObject({
      sourceId: 'f1dae341-aa3e-4bf7-970c-fd9bedfff67c',
      title: 'Infosys To Announce Second Quarter Results On October 23, 2026',
      url: 'https://www.bseindia.com/xml-data/corpfiling/AttachLive/4a39bee0-4f0d-4b6e-9383-284a0ca26e0f.pdf',
    });
    expect(refs[0]!.filedAt.toISOString()).toBe('2026-10-19T10:11:22.607Z');
  });

  it('drops filings older than `since`', async () => {
    const bse = new BseSource(harness(pages).client);
    const refs = await bse.listFilings(INFY, new Date('2026-10-12T00:00:00+05:30'));
    expect(refs.map((r) => r.sourceId)).toEqual(['a1f0c2d4-0001-4b6e-9c11-000000000001']);
  });

  it('downloads a PDF and rejects a non-PDF body', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]); // %PDF-1
    const h = harness((url) => (url.endsWith('good.pdf') ? new Response(pdf) : new Response('<html>error</html>')));
    const bse = new BseSource(h.client);
    const ref = { source: 'bse', sourceId: 'x', stockId: 1, docType: 'OTHER', title: 't', filedAt: new Date() } as const;
    expect(await bse.download({ ...ref, url: 'https://www.bseindia.com/good.pdf' })).toEqual(pdf);
    await expect(bse.download({ ...ref, url: 'https://www.bseindia.com/bad.pdf' })).rejects.toThrow(/not a PDF/);
  });
});

describe('watchlist ISIN verification against BSE bhavcopy (B-03, D19)', () => {
  const master = parseBhavcopy(fixture('bhavcopy-20261019.csv'));
  const rows = parseWatchlistCsv(readFileSync(new URL('../../../config/watchlist.csv', import.meta.url), 'utf8'));

  it('the recorded bhavcopy confirms 20/20 watchlist ISINs, with no name warnings', () => {
    const r = verifyWatchlist(rows, master);
    expect(r.verified).toHaveLength(20);
    expect([r.mismatches, r.noIsin, r.nameWarnings]).toEqual([[], [], []]);
  });

  it('fails on an ISIN mismatch and stops on a code with no ISIN', () => {
    const bad = [{ ...rows[0]!, isin: 'INE467B01029' }, { ...rows[1]!, bseCode: '999999' }];
    const r = verifyWatchlist(bad, master);
    expect(r.mismatches).toEqual([{ bseCode: '500209', csvIsin: 'INE467B01029', bseIsin: 'INE009A01021' }]);
    expect(r.noIsin).toEqual(['999999']);
  });

  it('name comparison is normalised and tolerates BSE 30-char truncation; mismatch is a warning', () => {
    expect(namesMatch('Navin Fluorine International Limited', 'NAVIN FLUORINE INTERNATIONAL L')).toBe(true);
    expect(namesMatch('The Indian Hotels Company Limited', 'THE INDIAN HOTELS COMPANY LTD')).toBe(true);
    expect(namesMatch('Larsen & Toubro Limited', 'LARSEN & TOUBRO LTD.')).toBe(true);
    expect(namesMatch('Infosys Limited', 'WIPRO LTD.')).toBe(false);
    const r = verifyWatchlist([{ ...rows[0]!, name: 'Wipro Limited' }], master);
    expect(r.verified).toHaveLength(1);
    expect(r.nameWarnings).toHaveLength(1);
  });
});

describe('ISIN check with per-code bhavcopy look-back (D32, D19)', () => {
  const row = (bseCode: string, isin: string) => ({ nseSymbol: '', bseCode, isin, name: bseCode });
  const m = (entries: [string, string][]): BseMaster => new Map(entries.map(([c, isin]) => [c, { isin, name: c }]));
  // Trading days, newest first; an illiquid code (503681) traded only on 22 Oct.
  const books: Record<string, BseMaster> = {
    '20261023': m([['500180', 'INE040A01034']]),
    '20261022': m([['500180', 'INE040A01034'], ['503681', 'INE927X01012']]),
    '20261021': m([['500180', 'INE040A01034']]),
  };
  const fetcher = (asked: string[]) => async (asOf: Date) => {
    const day = Object.keys(books).sort().reverse().find((d) => new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T00:00:00+05:30`) <= asOf);
    if (!day) throw new Error('no bhavcopy');
    asked.push(day);
    return { day, master: books[day]! };
  };

  it('looks back only for missing codes and reports the day that verified each ISIN', async () => {
    const asked: string[] = [];
    const r = await verifyWithLookback([row('500180', 'INE040A01034'), row('503681', 'INE927X01012')], fetcher(asked), new Date('2026-10-24T12:00:00+05:30'));
    expect(asked).toEqual(['20261023', '20261022']);
    expect(r.verifiedOn).toEqual({ '500180': '20261023', '503681': '20261022' });
    expect([r.mismatches, r.noIsin]).toEqual([[], []]);
  });

  it('stops after maxDays trading days and leaves the code unverified', async () => {
    const asked: string[] = [];
    const r = await verifyWithLookback([row('999999', 'INE000000000')], fetcher(asked), new Date('2026-10-24T12:00:00+05:30'), 2);
    expect(asked).toEqual(['20261023', '20261022']);
    expect(r.noIsin).toEqual(['999999']);
  });
});
