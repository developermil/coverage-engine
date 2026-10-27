import { describe, expect, it } from 'vitest';
import { BlockStop, noCooldown, PoliteClient } from '../src/sources/http.ts';
import { NseSource, type NseSessionStore } from '../src/sources/nse.ts';
import { probeOverrides, runNseProbe } from '../src/sources/nse-probe.ts';

const UA = 'coverage-engine/0.1 (equity research filings monitor; <=0.5 req/s)';
const HOME = 'https://www.nseindia.com/';
const home = () => new Response('<html>nse</html>', { headers: [['set-cookie', 'nsit=abc; Path=/; Max-Age=7200']] });
const row = '[{"symbol":"HDFCBANK","desc":"x","attchmntFile":"-","sort_date":"2026-10-26 10:00:00"}]';
const none: NseSessionStore = { load: () => null, save: () => undefined, clear: () => undefined };

function probe(responder: (url: string) => Response, maxNse: number | undefined) {
  const calls: string[] = [];
  const logs: string[] = [];
  const http = new PoliteClient({
    userAgent: UA, minIntervalMs: 0, retries: 3, backoffMs: 0, cookies: true, log: () => undefined, sleep: async () => undefined,
    fetch: async (input) => {
      calls.push(String(input));
      return responder(String(input));
    },
    ...probeOverrides({ noCooldown: true, maxNse }),
  });
  const nse = new NseSource(http, undefined, { session: none });
  return { calls, logs, run: () => runNseProbe({ nse, http, day: '20261026', prev: '20261023', log: (m) => logs.push(m) }) };
}

describe('ce nse probe caps (D97: VM probe = 1 warm-up + ≤ 2 API, no retry)', () => {
  it('--max-nse 3: 1 warm-up + 2 API calls are sent, the 3rd is not; exit 0', async () => {
    const p = probe((u) => (u === HOME ? home() : new Response(row)), 3);
    expect(await p.run()).toBe(0);
    expect(p.calls.length).toBe(3);
    expect(p.calls.filter((u) => u.includes('/api/')).length).toBe(2);
    expect(p.logs.some((l) => l.startsWith('cap reached'))).toBe(true);
    expect(p.logs.at(-1)).toContain('www.nseindia.com=3');
  });

  it('a 403 on the first API call stops at once: 2 requests, no retry; exit 1', async () => {
    const p = probe((u) => (u === HOME ? home() : new Response('denied', { status: 403 })), 3);
    expect(await p.run()).toBe(1);
    expect(p.calls.length).toBe(2);
  });

  it('a 503 is not retried under --max-nse', async () => {
    const p = probe((u) => (u === HOME ? home() : new Response('busy', { status: 503 })), 3);
    expect(await p.run()).toBe(1);
    expect(p.calls.length).toBe(2);
  });

  it('without --max-nse the overrides keep the client defaults', () => {
    expect(probeOverrides({ noCooldown: false, maxNse: undefined })).toEqual({});
    const o = probeOverrides({ noCooldown: true, maxNse: 3 });
    expect([o.retries, o.maxRequests, o.stop instanceof BlockStop]).toEqual([0, { 'www.nseindia.com': 3 }, true]);
    expect(o.cooldown).toEqual(noCooldown(new BlockStop()).cooldown);
  });
});
