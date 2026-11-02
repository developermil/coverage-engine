import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { loadDigestData } from '../src/digest/prisma-repo.ts';
import { HttpError } from '../src/sources/http.ts';
import { runLinkFetch, type LinkFetcher } from '../src/stages/link-fetch.ts';
import { PrismaAnalyseStageRepo } from '../src/stages/prisma-analyse-repo.ts';
import { PrismaLinkFetchRepo } from '../src/stages/prisma-link-fetch-repo.ts';

// `pnpm test:db` only: real Postgres, database ce_test, migrated by scripts/test-db.ts.
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, document, extraction, job_run RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

const HP_URL = 'https://www.hindustanpetroleum.com/documents/pdf/Post-Earning-Concall-Transcript-Q1FY2627.pdf';
const NSE_URL = 'https://www.hindustanpetroleum.com/documents/pdf/Transcript-Q2FY2627.pdf';
const PDF = new TextEncoder().encode('%PDF-1.7 the transcript');

describe('link-letter fetch on Postgres (B-11b)', () => {
  it('stores the linked transcript as a fetched doc whose link_of_id is the BSE or NSE letter; analyse skips the letter; link only is in the footer; a re-run fetches 0', async () => {
    const blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'ce-links-')));
    const stock = await db.stock.create({ data: { isin: 'INE094A01015', name: 'Hindustan Petroleum Corporation Limited', nseSymbol: 'HINDPETRO', bseCode: '500104' } });
    const filedAt = new Date('2026-07-29T18:00:00+05:30');
    const letter = async (sourceId: string, text: string, source = 'bse') => {
      const json = Buffer.from(JSON.stringify([text]));
      const { path } = await blobs.put(createHash('sha256').update(json).digest('hex'), json);
      const sha = createHash('sha256').update(sourceId).digest('hex');
      return db.document.create({
        data: { stockId: stock.id, source, sourceId, docType: 'TRANSCRIPT', url: `https://www.bseindia.com/${sourceId}.pdf`, filedAt, sha256: sha, blobPath: path, status: 'extracted', extraction: { create: { textRef: path } } },
      });
    };
    const hp = await letter('hp-1', `Sub: Transcript of the earnings call\n${HP_URL}\nKindly take the same on record.`);
    const lt = await letter('lt-1', 'Sub: Transcript\navailable at https://investors.larsentoubro.com/Transcripts-Archives.aspx');
    const nse = await letter('nse-1', `Sub: Transcript\n${NSE_URL}`, 'nse'); // D79: NSE letters are read too
    await letter('other-1', `Sub: Transcript\n${HP_URL}`, 'other'); // only the exchanges' filings are letters

    const sent: string[] = [];
    const fetcher: LinkFetcher = {
      async get(url) {
        sent.push(url);
        if (url !== HP_URL && url !== NSE_URL) throw new HttpError(404, url, `HTTP 404 from ${url}`);
        return { body: PDF, finalUrl: url };
      },
      requests: () => ({ 'www.hindustanpetroleum.com': sent.length }),
    };
    const repo = new PrismaLinkFetchRepo(db);
    let opened = 0; // listLinkPending carries each letter's blob path (D61)
    const readLinks = async (pdf: Uint8Array) => {
      opened += pdf.length ? 1 : 0;
      return [];
    };
    const r = await runLinkFetch({ repo, blobs, fetcher, readLinks });
    expect(r).toMatchObject({ ok: true, nIn: 3, nOut: 2, linkOnly: 1 });
    expect(opened).toBe(3);
    expect(sent).toEqual([HP_URL, 'https://investors.larsentoubro.com/Transcripts-Archives.aspx', NSE_URL]); // D106: the IR page is tried once

    const sha = createHash('sha256').update(PDF).digest('hex');
    const linked = await db.document.findMany({ where: { source: 'link' }, orderBy: { id: 'asc' } });
    expect(linked).toMatchObject([
      { stockId: stock.id, sourceId: 'bse:hp-1', docType: 'TRANSCRIPT', url: HP_URL, sha256: sha, status: 'fetched', linkOfId: hp.id, filedAt },
      { sourceId: 'nse:nse-1', url: NSE_URL, linkOfId: nse.id },
    ]);
    expect(await blobs.exists(sha)).toBe(true);
    expect((await db.document.findUniqueOrThrow({ where: { id: hp.id } })).linkStatus).toBe('fetched');

    // analyse reads the transcript (once extracted), not the letter it came from
    const toAnalyse = await new PrismaAnalyseStageRepo(db, blobs).listToAnalyse(['TRANSCRIPT']);
    expect(toAnalyse.map((d) => d.id)).not.toContain(hp.id);
    expect(toAnalyse.map((d) => d.id)).not.toContain(nse.id);
    expect(toAnalyse.map((d) => d.id)).toContain(lt.id);

    const { footer } = await loadDigestData(db, { forDate: '2026-07-30', now: new Date('2026-07-30T07:30:00+05:30'), capInr: 100, skippedPrompts: [], staleDays: 120, analysedDocTypes: ['RESULTS', 'TRANSCRIPT', 'INVESTOR_PPT'] });
    expect(footer.linkOnly).toEqual([{ label: expect.stringContaining('HINDPETRO'), url: lt.url, reason: 'IR page: HTTP 404 from https://investors.larsentoubro.com/Transcripts-Archives.aspx' }]);

    const again = await runLinkFetch({ repo, blobs, fetcher });
    expect(again).toMatchObject({ nIn: 0, nOut: 0 });
    expect(sent).toHaveLength(3); // nothing new: the IR page is not tried again
    expect(await db.document.count({ where: { source: 'link' } })).toBe(2);
  });
});
