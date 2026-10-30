import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { MemoryFetchRepo } from '../src/stages/memory-fetch-repo.ts';
import { runFetch } from '../src/stages/fetch.ts';
import type { DocType, FilingRef, FilingSource } from '../src/sources/types.ts';

const pdf = (s: string) => new TextEncoder().encode(`%PDF-1.7 ${s}`);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const countFiles = (dir: string): number =>
  readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countFiles(join(dir, e.name)) : 1), 0);

function setup(files: Record<string, Uint8Array | Error>, docs: [string, DocType][]) {
  const repo = new MemoryFetchRepo();
  for (const [sourceId, docType] of docs) repo.add({ stockId: 1, source: 'bse', sourceId, docType, url: `https://x/${sourceId}.pdf`, filedAt: new Date('2026-07-28T10:00:00Z') });
  const downloads: string[] = [];
  const source: FilingSource = {
    name: 'bse',
    async listFilings() {
      return [];
    },
    async download(ref: FilingRef) {
      downloads.push(ref.sourceId);
      const f = files[ref.sourceId];
      if (!f) throw new Error(`no fixture for ${ref.sourceId}`);
      if (f instanceof Error) throw f;
      return f;
    },
  };
  const dir = mkdtempSync(join(tmpdir(), 'ce-fetch-'));
  return { repo, sources: { bse: source }, blobs: new LocalBlobStore(dir), dir, downloads };
}

describe('fetch stage (B-05)', () => {
  it('skips a document linked to another copy (B-19 dedupe) unless includeLinked', async () => {
    const s = setup({ r: pdf('results'), n: pdf('nse copy') }, [['r', 'RESULTS'], ['n', 'RESULTS']]);
    s.repo.rows[1]!.dupOfId = 1;
    expect(await runFetch(s)).toMatchObject({ nIn: 1, nOut: 1 });
    expect(s.downloads).toEqual(['r']);
    expect(await runFetch({ ...s, includeLinked: true })).toMatchObject({ nIn: 1, nOut: 1 });
    expect(s.downloads).toEqual(['r', 'n']);
  });

  it('fetches non-OTHER discovered documents only; OTHER rows stay discovered', async () => {
    const s = setup({ r: pdf('results'), t: pdf('transcript') }, [['r', 'RESULTS'], ['o', 'OTHER'], ['t', 'TRANSCRIPT']]);
    const report = await runFetch(s);
    expect(report).toMatchObject({ ok: true, nIn: 2, nOut: 2, failed: 0 });
    expect(s.downloads).toEqual(['r', 't']);
    expect(s.repo.rows.map((d) => [d.sourceId, d.status])).toEqual([['r', 'fetched'], ['o', 'discovered'], ['t', 'fetched']]);
    expect(s.repo.jobRuns).toEqual([expect.objectContaining({ stage: 'fetch', ok: true, nIn: 2, nOut: 2 })]);
  });

  it('CONCALL_AUDIO is not fetched until B-22 (D48); it stays discovered', async () => {
    const s = setup({ r: pdf('results') }, [['a', 'CONCALL_AUDIO'], ['r', 'RESULTS']]);
    const report = await runFetch(s);
    expect(report).toMatchObject({ ok: true, nIn: 1, nOut: 1, failed: 0 });
    expect(s.downloads).toEqual(['r']);
    expect(s.repo.rows.map((d) => [d.sourceId, d.status])).toEqual([['a', 'discovered'], ['r', 'fetched']]);
  });

  it('duplicate hash (D21): two rows with identical bytes share sha256 and blob; one blob file; second write 0 bytes', async () => {
    const same = pdf('Q1 FY27 results');
    const s = setup({ result: same, outcome: same }, [['result', 'RESULTS'], ['outcome', 'RESULTS']]);
    const report = await runFetch(s);
    expect(report).toMatchObject({ ok: true, nOut: 2, bytesDownloaded: same.length * 2, bytesWritten: same.length });
    const [a, b] = s.repo.rows;
    expect([a!.status, b!.status]).toEqual(['fetched', 'fetched']);
    expect(a!.sha256).toBe(sha(same));
    expect(b!.sha256).toBe(a!.sha256);
    expect(b!.blobPath).toBe(a!.blobPath);
    expect(countFiles(s.dir)).toBe(1);
  });

  it('a failed download is recorded as failed with error text; other docs still fetch', async () => {
    const s = setup({ bad: new Error('HTTP 404 from https://x/bad.pdf'), good: pdf('ok') }, [['bad', 'RESULTS'], ['good', 'RESULTS']]);
    const report = await runFetch(s);
    expect(report).toMatchObject({ ok: false, nIn: 2, nOut: 1, failed: 1 });
    expect(s.repo.rows[0]).toMatchObject({ status: 'failed', error: 'HTTP 404 from https://x/bad.pdf', sha256: null });
    expect(s.repo.jobRuns[0]!.error).toMatch(/1 failed/);
  });

  it('a second run downloads 0 bytes (fetched and failed rows are not retried)', async () => {
    const s = setup({ r: pdf('r'), bad: new Error('boom') }, [['r', 'RESULTS'], ['bad', 'ANNUAL_REPORT']]);
    await runFetch(s);
    const second = await runFetch(s);
    expect(second).toMatchObject({ nIn: 0, nOut: 0, bytesDownloaded: 0, bytesWritten: 0 });
    expect(s.downloads).toEqual(['r', 'bad']);
  });

  it('--first N targets the same first N non-OTHER documents on every run', async () => {
    const s = setup({ a: pdf('a'), b: pdf('b'), c: pdf('c') }, [['a', 'RESULTS'], ['x', 'OTHER'], ['b', 'RESULTS'], ['c', 'RESULTS']]);
    expect(await runFetch({ ...s, first: 2 })).toMatchObject({ nIn: 2, nOut: 2 });
    expect(await runFetch({ ...s, first: 2 })).toMatchObject({ nIn: 0, nOut: 0, bytesDownloaded: 0 });
    expect(s.downloads).toEqual(['a', 'b']);
  });

  it('--ids fetches only those discovered documents (linked ones too, OTHER never); a second run fetches 0', async () => {
    const s = setup({ a: pdf('a'), b: pdf('b'), c: pdf('c') }, [['a', 'RESULTS'], ['x', 'OTHER'], ['b', 'TRANSCRIPT'], ['c', 'RESULTS']]);
    s.repo.rows[2]!.dupOfId = 1;
    expect(await runFetch({ ...s, ids: [2, 3, 4] })).toMatchObject({ ok: true, nIn: 2, nOut: 2 });
    expect(await runFetch({ ...s, ids: [2, 3, 4] })).toMatchObject({ nIn: 0, nOut: 0, bytesDownloaded: 0 });
    expect(s.downloads).toEqual(['b', 'c']);
    expect(s.repo.rows.map((d) => d.status)).toEqual(['discovered', 'discovered', 'fetched', 'fetched']);
  });

  it('--ids with --include-other also fetches a named OTHER document (S41: #2783 dup check); never CONCALL_AUDIO; never without --ids', async () => {
    const s = setup({ x: pdf('x'), y: pdf('y') }, [['x', 'OTHER'], ['y', 'OTHER'], ['z', 'CONCALL_AUDIO']]);
    expect(await runFetch({ ...s, includeOther: true })).toMatchObject({ nIn: 0 });
    expect(await runFetch({ ...s, ids: [1, 3], includeOther: true })).toMatchObject({ ok: true, nIn: 1, nOut: 1 });
    expect(s.downloads).toEqual(['x']);
    expect(s.repo.rows.map((d) => d.status)).toEqual(['fetched', 'discovered', 'discovered']);
  });
});
