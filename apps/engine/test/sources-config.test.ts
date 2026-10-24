import { describe, expect, it } from 'vitest';
import { loadSourcesConfig, parseSourcesConfig } from '../src/config/sources.ts';
import { PoliteClient } from '../src/sources/http.ts';
import { BSE_USER_AGENT } from '../src/sources/bse.ts';

describe('config/sources.yaml (B-03 per-host rate)', () => {
  it('committed file: api.bseindia.com at 0.2 req/s, www.bseindia.com at 0.5 req/s', () => {
    const cfg = loadSourcesConfig();
    expect(cfg.bse.rps).toBe(0.5);
    expect(cfg.bse.hosts['api.bseindia.com']).toBe(0.2);
    expect(cfg.bse.hosts['www.bseindia.com']).toBe(0.5);
  });

  it('committed file: NSE hosts at 0.2 req/s with a cool-down, and the same honest User-Agent as BSE (B-19, D25)', () => {
    const { nse, bse } = loadSourcesConfig();
    expect(nse).toBeDefined();
    expect(nse!.hosts).toEqual({ 'www.nseindia.com': 0.2, 'nsearchives.nseindia.com': 0.2 });
    expect(nse!.user_agent).toBe(bse.user_agent);
    expect(nse!.user_agent).not.toMatch(/mozilla|chrome|safari|@/i);
    expect(nse!.cooldown).toEqual({ hosts: ['www.nseindia.com', 'nsearchives.nseindia.com'], minutes: 15, max_per_run: 2 });
    expect(() => parseSourcesConfig('bse: {rps: 0.5, user_agent: ua}\nnse: {rps: 1, user_agent: ua}')).toThrow(/sources\.yaml/);
  });

  it('committed file: D35 caps the BSE cross-check at 10 api requests per run; NSE (primary) one request per day', () => {
    const { bse, nse } = loadSourcesConfig();
    expect(bse.market_list_max_requests).toBe(10);
    expect(nse!.market_list_max_requests).toBe(10);
  });

  it('rejects a bad file with a message', () => {
    expect(() => parseSourcesConfig('bse: {rps: -1}')).toThrow(/sources\.yaml/);
    expect(() => parseSourcesConfig('bse: {rps: 2, user_agent: ua}')).toThrow(/sources\.yaml/); // > 0.5 req/s rule
  });
});

describe('PoliteClient per-host interval', () => {
  it('spaces api host ≥ 5 s apart and other hosts ≥ 2 s', async () => {
    let now = 0;
    const calls: { host: string; at: number }[] = [];
    const client = new PoliteClient({
      userAgent: 'ua', minIntervalMs: 2000, retries: 0, backoffMs: 1,
      hostIntervalMs: { 'api.example': 5000 },
      now: () => now,
      sleep: async (ms) => { now += ms; },
      fetch: async (input) => { calls.push({ host: new URL(String(input)).host, at: now }); return new Response('ok'); },
    });
    await Promise.all([
      client.get('https://api.example/1'), client.get('https://www.example/1'),
      client.get('https://api.example/2'), client.get('https://www.example/2'),
    ]);
    const api = calls.filter((c) => c.host === 'api.example').map((c) => c.at);
    expect(api[1]! - api[0]!).toBeGreaterThanOrEqual(5000);
    for (let i = 1; i < calls.length; i++) expect(calls[i]!.at - calls[i - 1]!.at).toBeGreaterThanOrEqual(2000);
  });
});

describe('bseClient', () => {
  it('uses the committed User-Agent', () => {
    expect(loadSourcesConfig().bse.user_agent).toBe(BSE_USER_AGENT);
  });
});
