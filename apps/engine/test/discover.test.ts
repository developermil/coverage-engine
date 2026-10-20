import { describe, expect, it } from 'vitest';
import { MemoryDiscoverRepo } from '../src/stages/memory-discover-repo.ts';
import { runDiscover } from '../src/stages/discover.ts';
import type { FilingRef, FilingSource, Stock } from '../src/sources/types.ts';

const stock = (id: number, bseCode: string): Stock => ({ id, nseSymbol: `S${id}`, bseCode, isin: `INE00000000${id}`, name: `S${id}`, active: true });
const ref = (stockId: number, sourceId: string, docType: FilingRef['docType'] = 'RESULTS'): FilingRef => ({
  source: 'bse', sourceId, stockId, docType, title: sourceId, url: `https://x/${sourceId}.pdf`, filedAt: new Date('2026-10-16T10:00:00Z'),
});

function fakeSource(byStock: Record<number, FilingRef[] | Error>): FilingSource & { since: Date[] } {
  const since: Date[] = [];
  return {
    name: 'bse',
    since,
    async listFilings(s, d) {
      since.push(d);
      const r = byStock[s.id] ?? [];
      if (r instanceof Error) throw r;
      return r;
    },
    async download() {
      throw new Error('not used');
    },
  };
}

describe('discover stage (B-04)', () => {
  const since = new Date('2026-10-01T00:00:00+05:30');

  it('inserts discovered documents and writes a job_run row', async () => {
    const repo = new MemoryDiscoverRepo();
    const src = fakeSource({ 1: [ref(1, 'a'), ref(1, 'b', 'OTHER')], 2: [ref(2, 'c', 'TRANSCRIPT')] });
    const report = await runDiscover({ source: src, stocks: [stock(1, '500209'), stock(2, '500510')], repo, since });
    expect(report).toMatchObject({ ok: true, nIn: 3, nOut: 3 });
    expect(repo.documents.map((d) => [d.sourceId, d.docType, d.status])).toEqual([
      ['a', 'RESULTS', 'discovered'], ['b', 'OTHER', 'discovered'], ['c', 'TRANSCRIPT', 'discovered'],
    ]);
    expect(repo.jobRuns).toEqual([expect.objectContaining({ stage: 'discover', ok: true, nIn: 3, nOut: 3, error: null })]);
    expect(src.since).toEqual([since, since]);
  });

  it('a second run over the same filings inserts 0 rows', async () => {
    const repo = new MemoryDiscoverRepo();
    const src = fakeSource({ 1: [ref(1, 'a'), ref(1, 'b')] });
    await runDiscover({ source: src, stocks: [stock(1, '500209')], repo, since });
    const second = await runDiscover({ source: src, stocks: [stock(1, '500209')], repo, since });
    expect(second).toMatchObject({ ok: true, nIn: 2, nOut: 0 });
    expect(repo.documents).toHaveLength(2);
  });

  it('re-classifies existing rows that are still discovered; never touches fetched rows', async () => {
    const repo = new MemoryDiscoverRepo();
    await runDiscover({ source: fakeSource({ 1: [ref(1, 'a', 'OTHER'), ref(1, 'b', 'OTHER')] }), stocks: [stock(1, '500209')], repo, since });
    repo.documents[1]!.status = 'fetched';
    const report = await runDiscover({ source: fakeSource({ 1: [ref(1, 'a', 'RESULTS'), ref(1, 'b', 'RESULTS')] }), stocks: [stock(1, '500209')], repo, since });
    expect(report).toMatchObject({ ok: true, nIn: 2, nOut: 0, reclassified: 1 });
    expect(repo.documents.map((d) => [d.sourceId, d.docType, d.status])).toEqual([['a', 'RESULTS', 'discovered'], ['b', 'OTHER', 'fetched']]);
  });

  it('a failing stock is recorded in job_run.error; other stocks still run', async () => {
    const repo = new MemoryDiscoverRepo();
    const src = fakeSource({ 1: new Error('HTTP 503'), 2: [ref(2, 'c')] });
    const report = await runDiscover({ source: src, stocks: [stock(1, '500209'), stock(2, '500510')], repo, since });
    expect(report).toMatchObject({ ok: false, nIn: 1, nOut: 1 });
    expect(repo.jobRuns[0]!.error).toMatch(/500209: HTTP 503/);
  });
});
