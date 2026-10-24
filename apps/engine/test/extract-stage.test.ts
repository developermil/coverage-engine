import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { PdfExtractor, type Extractor } from '../src/extract/pdf.ts';
import type { DocType } from '../src/sources/types.ts';
import { runExtract } from '../src/stages/extract.ts';
import { MemoryExtractRepo } from '../src/stages/memory-extract-repo.ts';
import { makePdf } from './make-pdf.ts';

const LONG = 'RevenuefromoperationsProfitbeforetaxEarningspershare'.repeat(5); // 250 non-whitespace chars
const AR_PAGE = `Independent Auditors Report To the Members of Hindustan Unilever Limited ${LONG}`;

async function setup() {
  const blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'ce-extract-')));
  const repo = new MemoryExtractRepo();
  const add = async (docType: DocType, bytes: Uint8Array | null, status: 'fetched' | 'discovered' | 'extracted' = 'fetched') => {
    const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
    const blobPath = bytes ? (await blobs.put(sha256!, bytes)).path : null;
    repo.add({ docType, sha256, blobPath, status });
  };
  const results = makePdf([LONG, `${LONG} page two`]);
  await add('RESULTS', results); // 1
  await add('RESULTS', results); // 2: same bytes (D21), parsed once
  await add('RESULTS', makePdf([LONG, '', 'signature'])); // 3: 2 of 3 pages low-text → needs_ocr (D22)
  await add('ANNUAL_REPORT', makePdf([LONG, AR_PAGE])); // 4
  await add('RESULTS', new TextEncoder().encode('<html>not a pdf</html>')); // 5: extractor throws → failed
  await add('RESULTS', null, 'discovered'); // 6: not fetched yet, not listed
  await add('RESULTS', makePdf([LONG]), 'extracted'); // 7: already extracted, not listed
  const pdf = new PdfExtractor(blobs);
  const extractor: Extractor & { calls: number } = { calls: 0, extract: (d) => (extractor.calls++, pdf.extract(d)) };
  return { blobs, repo, extractor };
}

describe('extract stage (B-16b)', () => {
  it('fetched → extracted via the B-06 extractor; needs_ocr per D22; failures marked failed with error; run twice is idempotent', async () => {
    const { blobs, repo, extractor } = await setup();
    const r1 = await runExtract({ repo, extractor, blobs, log: () => {} });
    expect([r1.nIn, r1.nOut, r1.failed, r1.needsOcr, extractor.calls]).toEqual([5, 4, 1, 1, 4]);
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/^1 failed: #5: /);
    expect(repo.rows.map((x) => x.status)).toEqual(['extracted', 'extracted', 'extracted', 'extracted', 'failed', 'discovered', 'extracted']);
    expect(repo.rows[4]!.error).toBeTruthy();
    expect(repo.rows.map((x) => x.extraction?.needsOcr ?? null)).toEqual([false, false, true, false, null, null, null]);
    expect(repo.rows.map((x) => x.pages)).toEqual([2, 2, 3, 2, null, null, null]);
    expect(repo.rows[3]!.extraction!.sections).toMatchObject({ auditorReport: [2] });
    expect(repo.rows[0]!.extraction!.textRef).toBe(repo.rows[1]!.extraction!.textRef); // one text blob per sha256
    const text = JSON.parse(Buffer.from(await blobs.get(repo.rows[0]!.extraction!.textRef)).toString('utf8')) as string[];
    expect(text).toHaveLength(2);
    expect(text[0]).toContain('Revenuefromoperations');
    expect(repo.jobRuns[0]).toMatchObject({ stage: 'extract', ok: false, nIn: 5, nOut: 4 });

    const before = JSON.stringify(repo.rows);
    const r2 = await runExtract({ repo, extractor, blobs, log: () => {} });
    expect([r2.nIn, r2.nOut, r2.failed, r2.needsOcr, extractor.calls]).toEqual([0, 0, 0, 0, 4]);
    expect(r2.ok).toBe(true);
    expect(JSON.stringify(repo.rows)).toBe(before);
    expect(repo.jobRuns).toHaveLength(2);
  });
});
