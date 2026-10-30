import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { loadSourcesConfig } from '../src/config/sources.ts';
import { bseClient } from '../src/sources/bse.ts';
import { setBseBudget } from '../src/sources/bse-budget.ts';
import type { FilingRef, FilingSource } from '../src/sources/types.ts';
import { runFetch } from '../src/stages/fetch.ts';
import { MemoryFetchRepo } from '../src/stages/memory-fetch-repo.ts';
import { API_HOST, BseBudget, BseBudgetError, bseUseAllowed, istDate, MemoryBseRequestStore, pauseLine, pauseSince, softBse, WWW_HOST } from '../src/sources/bse-budget.ts';
import { nseClient } from '../src/sources/nse.ts';
import { PoliteClient, RequestCapError, SourceBlockedError } from '../src/sources/http.ts';

const API = `https://${API_HOST}/BseIndiaAPI/api/AnnSubCategoryGetData/w`;
const WWW = `https://${WWW_HOST}/xml-data/corpfiling/AttachLive/x.pdf`;
const CAPS = { api: 12, www: 40 };

/** A fake BSE: counts what reaches it; `status` per request (200 unless set). */
function fakeBse(status: (url: string, n: number) => number = () => 200) {
  const sent: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    sent.push(url);
    return new Response('{}', { status: status(url, sent.length) });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}
const client = (budget: BseBudget, fetch: typeof globalThis.fetch) =>
  new PoliteClient({ userAgent: 'test', minIntervalMs: 0, retries: 0, backoffMs: 0, fetch, sleep: async () => {}, ledger: budget, log: () => {} });

describe('budgeted BSE mode (D92): one daily cap per host shared by every job, in the DB', () => {
  it('a simulated day: the caps hold across 3 slots and a restart; a refused request is not sent and is logged once', async () => {
    let t = new Date('2026-10-28T00:00:00Z'); // 05:30 IST
    const now = () => t;
    const db = new MemoryBseRequestStore(now); // plays Postgres: outlives the process
    const logs: string[] = [];
    const bse = fakeBse();

    // 05:30 sweep: cross-check 5 api, then XBRL lists with the rest of the api cap (7) and their files on www
    const first = new BseBudget(db, CAPS, now, (m) => logs.push(m));
    first.context = { job: 'sweep', slot: '2026-10-28T05:30' };
    const sweep = client(first, bse.fetch);
    for (let i = 0; i < 12; i++) await sweep.get(API);
    for (let i = 0; i < 7; i++) await sweep.get(WWW);
    await expect(sweep.get(API)).rejects.toBeInstanceOf(BseBudgetError);
    await expect(sweep.get(API)).rejects.toBeInstanceOf(RequestCapError); // a stage treats it like a run cap
    expect(bse.sent.filter((u) => u.startsWith(API))).toHaveLength(12);

    // 07:30 bhavcopy: one www file
    t = new Date('2026-10-28T02:00:00Z');
    first.context = { job: 'bhavcopy', slot: '2026-10-28T07:30' };
    await client(first, bse.fetch).get(WWW);

    // restart (a new process, same DB), then the 12:30 discover: api still used up; www counts on from 8
    t = new Date('2026-10-28T07:00:00Z');
    const second = new BseBudget(db, CAPS, now, (m) => logs.push(m));
    second.context = { job: 'discover', slot: '2026-10-28T12:30' };
    const day = client(second, bse.fetch);
    await expect(day.get(API)).rejects.toThrow(/BSE daily cap reached: api\.bseindia\.com 12\/12 on 2026-10-28 IST; not sent/);
    for (let i = 0; i < 32; i++) await day.get(WWW);
    await expect(day.get(WWW)).rejects.toBeInstanceOf(BseBudgetError);

    expect([bse.sent.filter((u) => u.startsWith(API)).length, bse.sent.filter((u) => u.startsWith(WWW)).length]).toEqual([12, 40]);
    expect(await second.usage('2026-10-28')).toMatchObject({ api: 12, www: 40, blockedAt: null });
    expect(logs.filter((l) => /cap reached: api/.test(l))).toHaveLength(2); // once per process (first, then after the restart)
    expect(logs.filter((l) => /cap reached: www/.test(l))).toHaveLength(1);
    expect(db.rows.map((r) => `${r.job} ${r.slot?.slice(11)}`).reduce<Record<string, number>>((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {}))
      .toEqual({ 'sweep 05:30': 19, 'bhavcopy 07:30': 1, 'discover 12:30': 32 });

    // the next IST day starts at 0
    t = new Date('2026-10-28T18:31:00Z'); // 29 Oct 00:01 IST
    await client(second, bse.fetch).get(API);
    expect((await second.usage('2026-10-29')).api).toBe(1);
  });

  it('the first 403 pauses BSE for the rest of the IST day, on both hosts, also after a restart', async () => {
    let t = new Date('2026-10-28T00:00:00Z');
    const now = () => t;
    const db = new MemoryBseRequestStore(now);
    const bse = fakeBse((_url, n) => (n === 3 ? 403 : 200));
    const b = new BseBudget(db, CAPS, now, () => {});
    b.context = { job: 'sweep', slot: '2026-10-28T05:30' };
    const c = client(b, bse.fetch);
    await c.get(API);
    await c.get(API);
    await expect(c.get(API)).rejects.toBeInstanceOf(SourceBlockedError);
    await expect(c.get(WWW)).rejects.toThrow(/BSE paused until 2026-10-29 00:00 IST: 403 at 05:30:00 IST \(sweep 05:30\); not sent/);
    const restarted = new BseBudget(db, CAPS, now, () => {});
    await expect(client(restarted, bse.fetch).get(WWW)).rejects.toMatchObject({ reason: 'paused' });
    expect(bse.sent).toHaveLength(3);
    expect(await restarted.usage('2026-10-28')).toMatchObject({ api: 3, www: 0, blockedBy: 'sweep 05:30' });
    t = new Date('2026-10-28T18:31:00Z');
    await client(restarted, bse.fetch).get(WWW);
    expect(bse.sent).toHaveLength(4);
  });

  it('per serve job: the sweep runs the cross-check, XBRL and BSE fetches; bhavcopy the price file; 12:30 / 18:30 are NSE only', () => {
    const uses = ['crosscheck', 'xbrl', 'fetch', 'prices', 'per-stock'] as const;
    const table = Object.fromEntries(['sweep', 'bhavcopy', 'discover'].map((j) => [j, uses.filter((u) => bseUseAllowed(j, u))]));
    expect(table).toEqual({ sweep: ['crosscheck', 'xbrl', 'fetch'], bhavcopy: ['prices'], discover: [] });
    expect(uses.every((u) => bseUseAllowed(null, u))).toBe(true); // manual commands: only the daily caps apply
  });

  it('D107 BSE minimal mode: sweep_crosscheck_max_api 0 drops the cross-check from the sweep; XBRL and fetches stay', () => {
    expect(['crosscheck', 'xbrl', 'fetch'].filter((u) => bseUseAllowed('sweep', u as 'xbrl', { crosscheck: false }))).toEqual(['xbrl', 'fetch']);
    expect(bseUseAllowed(null, 'crosscheck', { crosscheck: false })).toBe(true); // a manual ce discover may still page it, under the cap
  });
});

describe('budgeted BSE mode (D92): wiring', () => {
  it('config (D107 minimal mode): on with daily caps 4 api / 40 www and no cross-check in the sweep', () => {
    const c = loadSourcesConfig().bse;
    expect([c.enabled, c.daily_api_cap, c.daily_www_cap, c.sweep_crosscheck_max_api]).toEqual([true, 4, 40, 0]);
  });

  it('every bseClient built while a budget is set uses it, with no cool-down (the first 403 pauses the day)', async () => {
    const db = new MemoryBseRequestStore();
    const budget = new BseBudget(db, { api: 1, www: 0 }, () => new Date(), () => {});
    const bse = fakeBse();
    setBseBudget(budget);
    try {
      const http = bseClient(loadSourcesConfig().bse, {}, { fetch: bse.fetch, sleep: async () => {} });
      await http.get(API);
      await expect(http.get(API)).rejects.toBeInstanceOf(BseBudgetError);
      await expect(http.get(WWW)).rejects.toBeInstanceOf(BseBudgetError);
    } finally {
      setBseBudget(null);
    }
    expect([bse.sent.length, db.rows.length]).toEqual([1, 1]);
  });

  it('fetch: a document whose BSE request the budget refuses stays discovered (not failed), logged once', async () => {
    const repo = new MemoryFetchRepo();
    const at = new Date('2026-10-28T10:00:00Z');
    for (const id of ['b1', 'b2']) repo.add({ stockId: 1, source: 'bse', sourceId: id, docType: 'RESULTS', url: `https://www.bseindia.com/${id}.pdf`, filedAt: at });
    repo.add({ stockId: 1, source: 'nse', sourceId: 'n1', docType: 'RESULTS', url: 'https://nsearchives.nseindia.com/n1.pdf', filedAt: at });
    const source = (name: FilingSource['name']): FilingSource => ({
      name,
      listFilings: async () => [],
      download: async (ref: FilingRef) => {
        if (name === 'bse') throw new BseBudgetError(WWW_HOST, 'cap', 'BSE daily cap reached: www.bseindia.com 40/40 on 2026-10-28 IST; not sent');
        return new TextEncoder().encode(`%PDF-1.7 ${ref.sourceId}`);
      },
    });
    const logs: string[] = [];
    const blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'ce-bse-budget-')));
    const r = await runFetch({ repo, sources: { bse: source('bse'), nse: source('nse') }, blobs, log: (m) => logs.push(m) });
    expect(r).toMatchObject({ ok: true, nOut: 1, failed: 0, notSent: 2 });
    expect(repo.rows.map((d) => [d.sourceId, d.status])).toEqual([['b1', 'discovered'], ['b2', 'discovered'], ['n1', 'fetched']]);
    expect(logs).toEqual(['fetch: #1 not sent (BSE daily cap reached: www.bseindia.com 40/40 on 2026-10-28 IST; not sent); 2 document(s) stay discovered for a later run']);
  });
});


describe('budgeted BSE mode (D92): a BSE stop ends the BSE step, not the serve job', () => {
  it('a BSE 403, pause or cap returns false with one line; an NSE block or another error still throws', async () => {
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    const blocked = new SourceBlockedError(403, 'https://api.bseindia.com/x', '403 blocked by api.bseindia.com (ref 1.2)');
    expect(await softBse(true, 'sweep discover', async () => { throw blocked; }, log)).toBe(false);
    expect(await softBse(true, 'sweep xbrl', async () => { throw new BseBudgetError(API_HOST, 'paused', 'BSE paused today (2026-10-28 IST, blocked); not sent'); }, log)).toBe(false);
    expect(logs).toEqual(['sweep discover: BSE stopped: 403 blocked by api.bseindia.com (ref 1.2)', 'sweep xbrl: BSE stopped: BSE paused today (2026-10-28 IST, blocked); not sent']);
    const nse = new SourceBlockedError(403, 'https://www.nseindia.com/api/x', '403 blocked by www.nseindia.com');
    await expect(softBse(true, 'sweep discover', async () => { throw nse; }, log)).rejects.toBe(nse);
    await expect(softBse(true, 'x', async () => { throw new Error('db down'); }, log)).rejects.toThrow('db down');
    await expect(softBse(false, 'x', async () => { throw blocked; }, log)).rejects.toBe(blocked); // no budget: D44 stage-level stop as before
    expect(await softBse(true, 'x', async () => true, log)).toBe(true);
  });
});

describe('D113: BSE no-retry after a no-response; a 403 or a no-response pauses BSE until 00:00 IST', () => {
  /** A BSE that does not answer request n (fetch rejects, like a reset or a timeout); 200 otherwise. */
  function silentBse(silent: (n: number) => boolean, status: (n: number) => number = () => 200) {
    const sent: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      sent.push(String(input));
      if (silent(sent.length)) throw new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
      return new Response('{}', { status: status(sent.length) });
    }) as typeof globalThis.fetch;
    return { sent, fetch };
  }
  const bseHttp = (budget: BseBudget, fetch: typeof globalThis.fetch) => {
    setBseBudget(budget);
    try {
      return bseClient(loadSourcesConfig().bse, {}, { fetch, sleep: async () => {}, log: () => {} });
    } finally {
      setBseBudget(null);
    }
  };

  it('a no-response from a BSE host is not retried and pauses BSE (both hosts) for the IST day', async () => {
    const t = new Date('2026-10-30T00:00:19Z'); // 05:30:19 IST, as on the VM on 28 and 30 Oct
    const now = () => t;
    const db = new MemoryBseRequestStore(now);
    const logs: string[] = [];
    const b = new BseBudget(db, { api: 4, www: 40 }, now, (m) => logs.push(m));
    b.context = { job: 'sweep', slot: '2026-10-30T05:30' };
    const bse = silentBse((n) => n === 1);
    const http = bseHttp(b, bse.fetch);
    await expect(http.get(API)).rejects.toThrow('fetch failed');
    expect(bse.sent).toHaveLength(1); // no second request (the S40 403 came on the retry)
    await expect(http.get(WWW)).rejects.toMatchObject({ reason: 'paused' });
    expect(bse.sent).toHaveLength(1);
    expect(await b.usage('2026-10-30')).toMatchObject({ api: 1, www: 0, pauseReason: 'no response', blockedBy: 'sweep 05:30' });
    expect(logs).toContain('BSE paused until 2026-10-31 00:00 IST: no response at 05:30:19 IST (sweep 05:30)');
  });

  it('a 403 pauses BSE the same way (no 15-min cool-down, no retry)', async () => {
    const t = new Date('2026-10-30T00:00:24Z');
    const db = new MemoryBseRequestStore(() => t);
    const logs: string[] = [];
    const b = new BseBudget(db, { api: 4, www: 40 }, () => t, (m) => logs.push(m));
    b.context = { job: 'sweep', slot: '2026-10-30T05:30' };
    const bse = silentBse(() => false, () => 403);
    const http = bseHttp(b, bse.fetch);
    await expect(http.get(API)).rejects.toBeInstanceOf(SourceBlockedError);
    await expect(http.get(API)).rejects.toMatchObject({ reason: 'paused' });
    expect(bse.sent).toHaveLength(1);
    expect(await b.usage('2026-10-30')).toMatchObject({ pauseReason: '403' });
    expect(logs).toContain('BSE paused until 2026-10-31 00:00 IST: 403 at 05:30:24 IST (sweep 05:30)');
  });

  it('while paused: 0 network calls, one log line per run; the pause survives a restart and ends at 00:00 IST', async () => {
    let t = new Date('2026-10-30T00:00:19Z');
    const now = () => t;
    const db = new MemoryBseRequestStore(now);
    const bse = silentBse((n) => n === 1);
    const first = new BseBudget(db, { api: 4, www: 40 }, now, () => {});
    first.context = { job: 'sweep', slot: '2026-10-30T05:30' };
    await expect(bseHttp(first, bse.fetch).get(API)).rejects.toThrow('fetch failed');

    t = new Date('2026-10-30T02:00:00Z'); // 07:30 IST, a new process
    const logs: string[] = [];
    const restarted = new BseBudget(db, { api: 4, www: 40 }, now, (m) => logs.push(m));
    restarted.context = { job: 'bhavcopy', slot: '2026-10-30T07:30' };
    const http = bseHttp(restarted, bse.fetch);
    for (let i = 0; i < 3; i++) await expect(http.get(WWW)).rejects.toMatchObject({ reason: 'paused' });
    expect(bse.sent).toHaveLength(1);
    expect(logs).toEqual(['BSE paused until 2026-10-31 00:00 IST: no response at 05:30:19 IST (sweep 05:30)']);

    t = new Date('2026-10-30T18:29:59Z'); // 23:59:59 IST: still paused
    await expect(http.get(WWW)).rejects.toMatchObject({ reason: 'paused' });
    t = new Date('2026-10-30T18:30:00Z'); // 00:00 IST 31 Oct: open again
    await http.get(WWW);
    expect(bse.sent).toHaveLength(2);
  });

  it('a folded-header answer is still re-sent leniently once and does not pause BSE', async () => {
    const db = new MemoryBseRequestStore();
    const b = new BseBudget(db, { api: 4, www: 40 }, () => new Date(), () => {});
    const folded = (async () => {
      throw new TypeError('fetch failed', { cause: new Error('Unexpected whitespace after header value') });
    }) as unknown as typeof globalThis.fetch;
    let lenient = 0;
    setBseBudget(b);
    try {
      const http = bseClient(loadSourcesConfig().bse, {}, { fetch: folded, lenientFetch: async () => (lenient++, new Response('{}')), sleep: async () => {}, log: () => {} });
      await http.get(API);
      await http.get(API);
    } finally {
      setBseBudget(null);
    }
    expect(lenient).toBe(2);
    expect((await b.usage(istDate(new Date()))).pauseReason).toBeNull();
  });

  it('NSE: a no-response is still retried as before (D25 unchanged)', async () => {
    let n = 0;
    const fetch = (async () => {
      if (++n === 1) throw new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
      return new Response('{}');
    }) as unknown as typeof globalThis.fetch;
    await nseClient(loadSourcesConfig().nse, { fetch, sleep: async () => {}, log: () => {} }).get('https://www.nseindia.com/api/x');
    expect(n).toBe(2);
  });

  it('pauseLine / pauseSince: the doctor INFO line and the digest text', () => {
    const u = { date: '2026-10-30', api: 3, www: 2, blockedAt: new Date('2026-10-30T00:00:24Z'), blockedBy: 'sweep 05:30', pauseReason: '403' as const };
    expect(pauseLine(u)).toBe('BSE paused until 2026-10-31 00:00 IST: 403 at 05:30:24 IST (sweep 05:30)');
    expect(pauseSince(u)).toBe('2026-10-30 05:30 IST (403)');
    expect(pauseSince({ ...u, blockedAt: null, blockedBy: null, pauseReason: null })).toBeNull();
  });
});
