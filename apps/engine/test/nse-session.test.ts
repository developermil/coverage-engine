import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PoliteClient } from '../src/sources/http.ts';
import { FileNseSession, NseRefusedError, NseSource, type NseSessionStore, type StoredSession } from '../src/sources/nse.ts';

const UA = 'coverage-engine/0.1 (equity research filings monitor; <=0.5 req/s)';
const T0 = Date.parse('2026-10-26T03:30:00Z');
const HOME = 'https://www.nseindia.com/';

// A fresh client per run, as each `ce` job builds its own; the clock is shared so the second run is "later the same day".
function run(clock: { now: number }, responder: (url: string, cookie: string | undefined) => Response) {
  const calls: { url: string; cookie: string | undefined }[] = [];
  const logs: string[] = [];
  const http = new PoliteClient({
    userAgent: UA, minIntervalMs: 5000, retries: 0, backoffMs: 1000, cookies: true,
    log: (m) => logs.push(m),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    fetch: async (input, init) => {
      const cookie = ((init?.headers ?? {}) as Record<string, string>).Cookie;
      calls.push({ url: String(input), cookie });
      return responder(String(input), cookie);
    },
  });
  return { http, calls, logs, warmUps: () => calls.filter((c) => c.url === HOME).length, api: () => calls.filter((c) => c.url.includes('/api/')).length };
}
const home = () => new Response('<html>nse</html>', { headers: [['set-cookie', 'nsit=abc; Path=/; Max-Age=7200; HttpOnly'], ['set-cookie', 'bm_sv=xyz; Domain=.nseindia.com; Max-Age=3600']] });
const ok = () => new Response('[]');
const fine = (url: string) => (url === HOME ? home() : ok());
const memory = (): NseSessionStore & { saved: StoredSession | null; clears: number } => {
  const m = {
    saved: null as StoredSession | null,
    clears: 0,
    load: () => m.saved,
    save: (s: StoredSession) => {
      m.saved = s;
    },
    clear: () => {
      m.saved = null;
      m.clears++;
    },
  };
  return m;
};
const day = (d: string) => [d, d] as const;

describe('NSE session cookie reuse (D54)', () => {
  it('cold run = 1 warm-up + N API calls; a second run within the cookie life = 0 warm-ups, stored cookie sent', async () => {
    const clock = { now: T0 };
    const store = memory();
    const a = run(clock, fine);
    const nseA = new NseSource(a.http, undefined, { session: store, now: () => clock.now });
    for (const d of ['20261021', '20261022', '20261023']) await nseA.announcements('', ...day(d));
    expect([a.warmUps(), a.api()]).toEqual([1, 3]);
    expect(store.saved).toEqual({ cookies: { nsit: 'abc', bm_sv: 'xyz' }, expiresAt: T0 + 3600_000 }); // earliest Max-Age wins

    clock.now = T0 + 30 * 60_000;
    const b = run(clock, fine);
    const nseB = new NseSource(b.http, undefined, { session: store, now: () => clock.now });
    for (const d of ['20261021', '20261022', '20261023']) await nseB.announcements('', ...day(d));
    expect([b.warmUps(), b.api()]).toEqual([0, 3]);
    expect([nseA.sessionReused(), nseB.sessionReused()]).toEqual([false, true]);
    expect(b.calls[0]!.cookie).toBe('nsit=abc; bm_sv=xyz');
    expect(b.logs.join('\n')).not.toMatch(/abc|xyz/);
  });

  // Live, 26 Oct 09:47 UTC: the stored expiresAt was the save instant itself, i.e. now + Max-Age 0 from an API answer.
  it('a cookie deleted by an API answer (Max-Age=0 or a past Expires) is dropped and does not expire the session', async () => {
    const clock = { now: T0 };
    const store = memory();
    const deleting = (url: string) =>
      url === HOME
        ? home()
        : new Response('[]', { headers: [['set-cookie', 'AKA_A2=; Path=/; Max-Age=0'], ['set-cookie', 'old=; Expires=Thu, 01 Jan 1970 00:00:00 GMT']] });
    const a = run(clock, deleting);
    await new NseSource(a.http, undefined, { session: store, now: () => clock.now }).announcements('', ...day('20261023'));
    expect(store.saved!.cookies).toEqual({ nsit: 'abc', bm_sv: 'xyz' });
    expect(store.saved!.expiresAt).toBe(T0 + 3600_000);

    clock.now = T0 + 30 * 60_000;
    const b = run(clock, fine);
    await new NseSource(b.http, undefined, { session: store, now: () => clock.now }).announcements('', ...day('20261023'));
    expect([b.warmUps(), b.api()]).toEqual([0, 1]);
  });

  it('an expired cookie (or none stored) warms up again', async () => {
    const clock = { now: T0 };
    const store = memory();
    store.saved = { cookies: { nsit: 'old' }, expiresAt: T0 - 1 };
    const a = run(clock, fine);
    await new NseSource(a.http, undefined, { session: store, now: () => clock.now }).announcements('', ...day('20261023'));
    expect([a.warmUps(), a.api()]).toEqual([1, 1]);
    expect(a.calls[1]!.cookie).toBe('nsit=abc; bm_sv=xyz');
  });

  it('a session that expires within the safety margin counts as expired', async () => {
    const clock = { now: T0 };
    const store = memory();
    store.saved = { cookies: { nsit: 'old' }, expiresAt: T0 + 60_000 };
    const a = run(clock, fine);
    await new NseSource(a.http, undefined, { session: store, now: () => clock.now }).announcements('', ...day('20261023'));
    expect(a.warmUps()).toBe(1);
  });

  it('a rejected stored cookie (401/403 on the first API call) is cleared: 1 warm-up, the call retried once', async () => {
    const clock = { now: T0 };
    const store = memory();
    store.saved = { cookies: { nsit: 'stale' }, expiresAt: T0 + 3600_000 };
    const a = run(clock, (url, cookie) => (url === HOME ? home() : cookie?.includes('stale') ? new Response('denied', { status: 403 }) : ok()));
    const rows = await new NseSource(a.http, undefined, { session: store, now: () => clock.now }).announcements('', ...day('20261023'));
    expect(rows).toEqual([]);
    expect(a.calls.map((c) => [c.url.split('?')[0], c.cookie])).toEqual([
      ['https://www.nseindia.com/api/corporate-announcements', 'nsit=stale'],
      [HOME, undefined], // the rejected cookie is dropped before the warm-up
      ['https://www.nseindia.com/api/corporate-announcements', 'nsit=abc; bm_sv=xyz'],
    ]);
    expect(store.clears).toBe(1);
    expect(store.saved?.cookies).toEqual({ nsit: 'abc', bm_sv: 'xyz' });
  });

  it('refused again after the fresh warm-up is the D25 stop (NseRefusedError), 3 requests, nothing stored', async () => {
    const clock = { now: T0 };
    const store = memory();
    store.saved = { cookies: { nsit: 'stale' }, expiresAt: T0 + 3600_000 };
    const a = run(clock, (url) => (url === HOME ? home() : new Response('denied', { status: 403 })));
    const err = await new NseSource(a.http, undefined, { session: store, now: () => clock.now }).announcements('', ...day('20261023')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NseRefusedError);
    expect(a.calls).toHaveLength(3);
    expect(store.saved).toBeNull();
  });

  it('without a store the behaviour is unchanged: 1 warm-up per NseSource', async () => {
    const clock = { now: T0 };
    const a = run(clock, fine);
    await new NseSource(a.http).announcements('', ...day('20261023'));
    const b = run(clock, fine);
    await new NseSource(b.http).announcements('', ...day('20261023'));
    expect([a.warmUps(), b.warmUps()]).toEqual([1, 1]);
  });

  it('FileNseSession round-trips through a JSON file, treats a corrupt file as missing, and clear removes it', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'nse-session-')), 'sub', 'nse-session.json');
    const f = new FileNseSession(path);
    expect(f.load()).toBeNull();
    f.save({ cookies: { nsit: 'abc' }, expiresAt: T0 });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ cookies: { nsit: 'abc' }, expiresAt: T0 });
    expect(new FileNseSession(path).load()).toEqual({ cookies: { nsit: 'abc' }, expiresAt: T0 });
    writeFileSync(path, '{not json');
    expect(f.load()).toBeNull();
    writeFileSync(path, JSON.stringify({ cookies: { nsit: 1 }, expiresAt: 'x' }));
    expect(f.load()).toBeNull();
    f.clear();
    expect(f.load()).toBeNull();
    f.clear(); // no file: no error
  });
});
