import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSourcesConfig, parseSourcesConfig } from '../src/config/sources.ts';
import { BlockStop, noCooldown, PoliteClient, RequestCapError, SourceBlockedError, SourceCoolingError } from '../src/sources/http.ts';

const AKAMAI_403 = (ref: string) =>
  `<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY>Reference&#32;&#35;${ref.replaceAll('.', '&#46;')}</BODY></HTML>`;
const MIN = 60_000;
const API = 'https://api.bseindia.com/a';
const WWW = 'https://www.bseindia.com/b.pdf';

/** Real Date.now/setTimeout under vitest fake timers; `script` answers each request in order (403 or ok). */
function harness(script: ('403' | 'ok')[]) {
  const calls: { url: string; at: number }[] = [];
  const logs: string[] = [];
  const client = new PoliteClient({
    userAgent: 'coverage-engine/test',
    minIntervalMs: 2000,
    retries: 0,
    backoffMs: 1000,
    cooldown: { hosts: ['api.bseindia.com'], ms: 15 * MIN, maxPerRun: 2 },
    log: (m) => logs.push(m),
    fetch: async (input) => {
      calls.push({ url: String(input), at: Date.now() });
      const next = script.shift() ?? 'ok';
      return next === '403' ? new Response(AKAMAI_403(`18.ref${calls.length}`), { status: 403 }) : new Response('ok');
    },
  });
  return { client, calls, logs };
}

/** Settles `p` while advancing fake time; returns the value or the error. */
async function settle<T>(p: Promise<T>): Promise<T | unknown> {
  const out = p.catch((e: unknown) => e);
  await vi.runAllTimersAsync();
  return out;
}

describe('PoliteClient host cool-down after 403 (B-03)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it('403 → 15-min cool-down → same request retried once and succeeds', async () => {
    const h = harness(['403', 'ok']);
    const body = await settle(h.client.get(API));
    expect(new TextDecoder().decode(body as Uint8Array)).toBe('ok');
    expect(h.calls.map((c) => c.url)).toEqual([API, API]);
    expect(h.calls[1]!.at - h.calls[0]!.at).toBe(15 * MIN);
  });

  it('logs cool-down start and end with the Akamai ref', async () => {
    const h = harness(['403', 'ok']);
    await settle(h.client.get(API));
    expect(h.logs).toHaveLength(2);
    expect(h.logs[0]).toMatch(/cool-down 1\/2 start api\.bseindia\.com.*15 min.*ref 18\.ref1/);
    expect(h.logs[1]).toMatch(/cool-down 1\/2 end api\.bseindia\.com.*ref 18\.ref1/);
  });

  it('nothing is sent to the cooling host; queued work for it waits', async () => {
    const h = harness(['403', 'ok', 'ok']);
    const a = h.client.get(API);
    const b = h.client.get(`${API}?stock=2`);
    await settle(Promise.all([a, b]));
    expect(h.calls.map((c) => c.url)).toEqual([API, API, `${API}?stock=2`]);
    expect(h.calls[1]!.at).toBe(15 * MIN);
    expect(h.calls[2]!.at).toBeGreaterThanOrEqual(15 * MIN + 2000);
  });

  it('second 403 after the cool-down fails that stock and starts another cool-down', async () => {
    const h = harness(['403', '403', 'ok']);
    const a = settle(h.client.get(API));
    const b = settle(h.client.get(`${API}?stock=2`));
    const errA = await a;
    expect(errA).toBeInstanceOf(SourceBlockedError);
    expect(new TextDecoder().decode((await b) as Uint8Array)).toBe('ok');
    // stock 2 is sent only after cool-down #2 ends, and is not itself retried
    expect(h.calls.map((c) => c.at)).toEqual([0, 15 * MIN, 30 * MIN]);
    expect(h.logs.filter((l) => / start /.test(l))).toHaveLength(2);
    expect(h.logs.at(-1)).toMatch(/cool-down 2\/2 end/);
  });

  it('cap of 2 cool-downs per run; after that the host fails fast with "source cooling"', async () => {
    const h = harness(['403', '403', '403']);
    const results = [API, `${API}?2`, `${API}?3`, `${API}?4`].map((u) => settle(h.client.get(u)));
    const [e1, e2, e3, e4] = await Promise.all(results);
    expect(e1).toBeInstanceOf(SourceBlockedError); // 403, cool-down #1, retry 403 → cool-down #2
    expect(e2).toBeInstanceOf(SourceBlockedError); // after #2: 403, cap reached
    expect(e3).toBeInstanceOf(SourceCoolingError);
    expect(e4).toBeInstanceOf(SourceCoolingError);
    expect((e3 as Error).message).toMatch(/source cooling/);
    expect(e3).toMatchObject({ host: 'api.bseindia.com', ref: '18.ref3' }); // the 403 that found no cool-down left
    expect(h.calls).toHaveLength(3);
    expect(h.logs.filter((l) => / start /.test(l))).toHaveLength(2);
  });

  it('api.bseindia.com cooling does not block a www.bseindia.com request (per-host queue)', async () => {
    const h = harness(['403', 'ok', 'ok']);
    const a = h.client.get(API);
    await vi.advanceTimersByTimeAsync(0); // api request sent, 403, cool-down started
    const w = h.client.get(WWW);
    await vi.advanceTimersByTimeAsync(5000);
    expect(new TextDecoder().decode(await w)).toBe('ok');
    expect(h.calls.map((c) => [c.url, c.at])).toEqual([
      [API, 0],
      [WWW, 2000], // global 0.5 req/s spacing still holds across hosts
    ]);
    await settle(a);
    expect(h.calls.at(-1)).toEqual({ url: API, at: 15 * MIN });
  });

  it('two hosts never send closer than minIntervalMs apart (source-wide 0.5 req/s)', async () => {
    const h = harness([]);
    await settle(Promise.all([h.client.get(API), h.client.get(WWW), h.client.get(`${API}?2`), h.client.get(`${WWW}?2`)]));
    const ats = h.calls.map((c) => c.at).sort((x, y) => x - y);
    expect(ats).toEqual([0, 2000, 4000, 6000]);
  });

  it('other hosts are not cooled and their 403 is not retried', async () => {
    const h = harness(['403']);
    expect(await settle(h.client.get(WWW))).toBeInstanceOf(SourceBlockedError);
    expect(h.calls).toHaveLength(1);
    expect(h.logs).toEqual([]);
  });
});

describe('config/sources.yaml cool-down', () => {
  it('committed file: api.bseindia.com cools down 15 min, cap 2 per run', () => {
    const cfg = loadSourcesConfig();
    expect(cfg.bse.cooldown).toEqual({ hosts: ['api.bseindia.com'], minutes: 15, max_per_run: 2 });
  });

  it('defaults to 15 min and cap 2 when omitted', () => {
    const cfg = parseSourcesConfig('bse: {rps: 0.5, user_agent: ua}');
    expect(cfg.bse.cooldown).toEqual({ hosts: [], minutes: 15, max_per_run: 2 });
  });
});

describe('--no-cooldown: the first 403 stops the run (D66)', () => {
  it('a 403 is thrown at once (0 retries, no cool-down), and every later request of any client sharing the stop is not sent', async () => {
    const stop = new BlockStop();
    const calls: string[] = [];
    const make = (answer: () => Response) =>
      new PoliteClient({
        userAgent: 'coverage-engine/test', minIntervalMs: 0, retries: 3, backoffMs: 1000, sleep: async () => undefined,
        ...noCooldown(stop),
        fetch: async (input) => (calls.push(String(input)), answer()),
      });
    const bse = make(() => new Response(AKAMAI_403('18.abc'), { status: 403 }));
    const nse = make(() => new Response('ok'));
    const err = await bse.get(API).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceBlockedError);
    expect(calls).toEqual([API]);
    expect(stop.blocked?.ref).toBe('18.abc');
    expect(await bse.get(WWW).catch((e: unknown) => e)).toBeInstanceOf(SourceCoolingError);
    const other = await nse.get('https://nsearchives.nseindia.com/x.pdf').catch((e: unknown) => e);
    expect(other).toBeInstanceOf(SourceCoolingError);
    expect((other as Error).message).toMatch(/run stopped after the first 403.*18\.abc.*not sent/);
    expect(calls).toEqual([API]);
  });
});

describe('PoliteClient per-host request cap (night runner)', () => {
  it('a request over the host cap is not sent and throws RequestCapError; other hosts are unaffected', async () => {
    const sent: string[] = [];
    const client = new PoliteClient({
      userAgent: 'coverage-engine/test', minIntervalMs: 0, retries: 0, backoffMs: 0, maxRequests: { 'api.bseindia.com': 2 },
      fetch: async (input) => (sent.push(String(input)), new Response('ok')),
    });
    await client.get(API);
    await client.get(API);
    await expect(client.get(API)).rejects.toBeInstanceOf(RequestCapError);
    await client.get(WWW);
    expect(sent).toEqual([API, API, WWW]);
    expect(client.requests('api.bseindia.com')).toBe(2);
  });
});
