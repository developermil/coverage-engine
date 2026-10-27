import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { loadSourcesConfig, parseSourcesConfig } from '../src/config/sources.ts';
import { bseClient } from '../src/sources/bse.ts';
import { BSE_OFF, bseStage } from '../src/sources/bse-switch.ts';
import { RequestCapError } from '../src/sources/http.ts';
import type { FilingRef, FilingSource } from '../src/sources/types.ts';
import { runFetch } from '../src/stages/fetch.ts';
import { MemoryFetchRepo } from '../src/stages/memory-fetch-repo.ts';

const BSE_MIN = 'bse: { rps: 0.5, user_agent: "ua" }';

describe('D90: BSE switch (config/sources.yaml bse.enabled) for the shadow run', () => {
  it('bse.enabled defaults to true and parses false', () => {
    expect(parseSourcesConfig(BSE_MIN).bse.enabled).toBe(true);
    expect(parseSourcesConfig('bse: { enabled: false, rps: 0.5, user_agent: "ua" }').bse.enabled).toBe(false);
  });

  it('a BSE client built while BSE is off sends nothing, even when a caller passes its own caps', async () => {
    const cfg = { ...loadSourcesConfig().bse, enabled: false };
    const sent: string[] = [];
    const fetch = (async (url: string) => {
      sent.push(url);
      return new Response('{}');
    }) as typeof globalThis.fetch;
    const http = bseClient(cfg, { marketList: true }, { fetch, sleep: async () => {}, maxRequests: { 'api.bseindia.com': 10 } });
    await expect(http.get('https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w')).rejects.toBeInstanceOf(RequestCapError);
    await expect(http.get('https://www.bseindia.com/xml-data/corpfiling/AttachLive/x.pdf')).rejects.toBeInstanceOf(RequestCapError);
    expect(sent).toEqual([]);
  });

  it('bseStage: off → skipped with one log line, the stage never runs; on → runs, no line', async () => {
    const logs: string[] = [];
    let ran = 0;
    const run = async () => (ran++, false);
    expect(await bseStage(false, 'xbrl', run, true, (m) => logs.push(m))).toBe(true);
    expect([ran, logs]).toEqual([0, [`${BSE_OFF}: xbrl skipped`]]);
    expect(await bseStage(true, 'xbrl', run, true, (m) => logs.push(m))).toBe(false);
    expect([ran, logs.length]).toEqual([1, 1]);
  });

  it('fetch: documents of a skipped source stay discovered (not failed); the others are fetched', async () => {
    const repo = new MemoryFetchRepo();
    const at = new Date('2026-10-27T10:00:00Z');
    repo.add({ stockId: 1, source: 'bse', sourceId: 'b1', docType: 'RESULTS', url: 'https://www.bseindia.com/b1.pdf', filedAt: at });
    repo.add({ stockId: 1, source: 'nse', sourceId: 'n1', docType: 'RESULTS', url: 'https://nsearchives.nseindia.com/n1.pdf', filedAt: at });
    const downloads: string[] = [];
    const source = (name: FilingSource['name']): FilingSource => ({
      name,
      listFilings: async () => [],
      download: async (ref: FilingRef) => (downloads.push(ref.sourceId), new TextEncoder().encode(`%PDF-1.7 ${ref.sourceId}`)),
    });
    const logs: string[] = [];
    const blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'ce-bse-off-')));
    const r = await runFetch({ repo, sources: { nse: source('nse') }, blobs, skipSources: ['bse'], log: (m) => logs.push(m) });
    expect(r).toMatchObject({ ok: true, nIn: 1, nOut: 1, failed: 0, skipped: 1 });
    expect(downloads).toEqual(['n1']);
    expect(repo.rows.map((d) => [d.sourceId, d.status])).toEqual([['b1', 'discovered'], ['n1', 'fetched']]);
    expect(logs).toEqual(['fetch: 1 document(s) of source bse skipped (source off); they stay discovered']);
  });
});
