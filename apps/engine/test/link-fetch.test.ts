import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { BlobStore } from '../src/blob/types.ts';
import { HttpError, SourceBlockedError } from '../src/sources/http.ts';
import { companyHost, runLinkFetch, type LinkFetcher } from '../src/stages/link-fetch.ts';
import { MemoryLinkFetchRepo } from '../src/stages/memory-link-fetch-repo.ts';

class MemoryBlobs implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(sha256: string, bytes: Uint8Array) {
    const path = `${sha256.slice(0, 2)}/${sha256}`;
    const written = this.blobs.has(path) ? 0 : bytes.length;
    this.blobs.set(path, bytes);
    return { path, written };
  }
  async get(path: string) {
    return this.blobs.get(path)!;
  }
  async exists(sha256: string) {
    return this.blobs.has(`${sha256.slice(0, 2)}/${sha256}`);
  }
}

const PDF = new TextEncoder().encode('%PDF-1.7 transcript bytes');
const letter = (body: string) => `Sub: Transcript of the Earnings Conference Call\n${body}\nKindly take the same on record.`;
const LETTERS = {
  HINDPETRO: letter('https://www.hindustanpetroleum.com/documents/pdf/Post-Earning-Concall-Transcript-Q1FY2627.pdf'),
  ADANIPORTS: letter('https://www.adaniports.com/-\n/media/project/ports/investor/transcripts/transcript.pdf'),
  LT: letter('available at https://investors.larsentoubro.com/Transcripts-Archives.aspx'),
  TWO: letter('https://www.abc.co.in/a1.pdf and https://www.abc.co.in/b2.pdf'),
};

/** A fake fetcher that counts requests by host; `bodies` maps URL → bytes or an error. */
function fetcher(bodies: Record<string, Uint8Array | Error>): LinkFetcher & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async get(url) {
      sent.push(url);
      const b = bodies[url] ?? new HttpError(404, url, `HTTP 404 from ${url}`);
      if (b instanceof Error) throw b;
      return b;
    },
    requests() {
      return Object.fromEntries([...new Set(sent.map(companyHost))].map((h) => [h, sent.filter((u) => companyHost(u) === h).length]));
    },
  };
}

async function setup(letters: Record<string, string | string[]>) {
  const blobs = new MemoryBlobs();
  const repo = new MemoryLinkFetchRepo();
  for (const [symbol, text] of Object.entries(letters)) {
    const json = Buffer.from(JSON.stringify(Array.isArray(text) ? text : [text]));
    const { path } = await blobs.put(createHash('sha256').update(json).digest('hex'), json);
    repo.add({ stockId: repo.rows.length + 1, source: 'bse', sourceId: `ann-${symbol}`, filedAt: new Date('2026-08-03T10:00:00Z'), url: `https://www.bseindia.com/${symbol}.pdf`, textRef: path, label: symbol });
  }
  return { blobs, repo };
}

const HP_URL = 'https://www.hindustanpetroleum.com/documents/pdf/Post-Earning-Concall-Transcript-Q1FY2627.pdf';
const AP_URL = 'https://www.adaniports.com/-/media/project/ports/investor/transcripts/transcript.pdf';

describe('B-11b transcript link-letter fetch (D23)', () => {
  it('fetches the one printed PDF once per letter, stores it by sha256 as a fetched TRANSCRIPT doc whose source is the BSE filing', async () => {
    const { blobs, repo } = await setup({ HINDPETRO: LETTERS.HINDPETRO, ADANIPORTS: LETTERS.ADANIPORTS });
    const f = fetcher({ [HP_URL]: PDF, [AP_URL]: PDF });
    const r = await runLinkFetch({ repo, blobs, fetcher: f });
    expect(r).toMatchObject({ ok: true, nIn: 2, nOut: 2, linkOnly: 0, transcripts: 0, failed: 0 });
    expect(f.sent).toEqual([HP_URL, AP_URL]);
    expect(r.requests).toEqual({ 'www.hindustanpetroleum.com': 1, 'www.adaniports.com': 1 });
    const sha = createHash('sha256').update(PDF).digest('hex');
    expect(repo.linked).toEqual([
      { linkOfId: 1, stockId: 1, source: 'link', sourceId: 'bse:ann-HINDPETRO', docType: 'TRANSCRIPT', url: HP_URL, sha256: sha, blobPath: `${sha.slice(0, 2)}/${sha}`, status: 'fetched' },
      { linkOfId: 2, stockId: 2, source: 'link', sourceId: 'bse:ann-ADANIPORTS', docType: 'TRANSCRIPT', url: AP_URL, sha256: sha, blobPath: `${sha.slice(0, 2)}/${sha}`, status: 'fetched' },
    ]);
    expect(repo.rows.map((d) => d.linkStatus)).toEqual(['fetched', 'fetched']);
  });

  it('a re-run fetches 0 (every letter has an outcome)', async () => {
    const { blobs, repo } = await setup({ HINDPETRO: LETTERS.HINDPETRO, LT: LETTERS.LT, TWO: LETTERS.TWO });
    await runLinkFetch({ repo, blobs, fetcher: fetcher({ [HP_URL]: PDF }) });
    const again = fetcher({ [HP_URL]: PDF });
    const r = await runLinkFetch({ repo, blobs, fetcher: again });
    expect(again.sent).toEqual([]);
    expect(r).toMatchObject({ nIn: 0, nOut: 0 });
    expect(repo.linked).toHaveLength(1);
  });

  it('a letter with 0 or ≥ 2 candidate URLs is not fetched and is listed (link only, with the reason)', async () => {
    const { blobs, repo } = await setup({ LT: LETTERS.LT, TWO: LETTERS.TWO });
    const f = fetcher({});
    const r = await runLinkFetch({ repo, blobs, fetcher: f });
    expect(f.sent).toEqual([]);
    expect(r).toMatchObject({ ok: true, nIn: 2, nOut: 0, linkOnly: 2 });
    expect(repo.rows.map((d) => [d.linkStatus, d.linkError])).toEqual([
      ['link_only', 'no PDF URL on the company domain: https://investors.larsentoubro.com/Transcripts-Archives.aspx'],
      ['link_only', '2 PDF URLs, none names a transcript: https://www.abc.co.in/a1.pdf, https://www.abc.co.in/b2.pdf'],
    ]);
    expect(await repo.listLinkOnly()).toEqual([
      { label: 'LT', url: 'https://www.bseindia.com/LT.pdf', reason: 'no PDF URL on the company domain: https://investors.larsentoubro.com/Transcripts-Archives.aspx' },
      { label: 'TWO', url: 'https://www.bseindia.com/TWO.pdf', reason: '2 PDF URLs, none names a transcript: https://www.abc.co.in/a1.pdf, https://www.abc.co.in/b2.pdf' },
    ]);
  });

  it('a full transcript is marked and never fetched', async () => {
    const page = `Moderator: good day. ${'Management remarks on growth. '.repeat(40)}`;
    const { blobs, repo } = await setup({ BEL: [page, page, page] });
    const r = await runLinkFetch({ repo, blobs, fetcher: fetcher({}) });
    expect(r).toMatchObject({ nIn: 1, nOut: 0, transcripts: 1 });
    expect(repo.rows[0]!.linkStatus).toBe('transcript');
  });

  it('a URL that answers 404 or with something that is not a PDF is "link only" with the reason; nothing is stored', async () => {
    const { blobs, repo } = await setup({ HINDPETRO: LETTERS.HINDPETRO, ADANIPORTS: LETTERS.ADANIPORTS });
    const r = await runLinkFetch({ repo, blobs, fetcher: fetcher({ [AP_URL]: new TextEncoder().encode('<!doctype html><html>IR page</html>') }) });
    expect(r).toMatchObject({ ok: true, nOut: 0, linkOnly: 2 });
    expect(repo.rows.map((d) => d.linkError)).toEqual([`HTTP 404 from ${HP_URL}`, `not a PDF (starts "<!doctype ht"): ${AP_URL}`]);
    expect(repo.linked).toEqual([]);
    expect(blobs.blobs.size).toBe(2); // the two letters' text only
  });

  it('a 403 stops the run: that letter is failed (retried next run), the rest stay pending, the job is logged, then it throws', async () => {
    const { blobs, repo } = await setup({ HINDPETRO: LETTERS.HINDPETRO, ADANIPORTS: LETTERS.ADANIPORTS });
    const f = fetcher({ [HP_URL]: new SourceBlockedError(403, HP_URL, '403 blocked by www.hindustanpetroleum.com') });
    await expect(runLinkFetch({ repo, blobs, fetcher: f })).rejects.toThrow(/403 blocked/);
    expect(f.sent).toEqual([HP_URL]);
    expect(repo.rows.map((d) => d.linkStatus)).toEqual(['failed', null]);
    expect(repo.jobRuns[0]).toMatchObject({ stage: 'links', ok: false });
    expect(await repo.listLinkOnly()).toEqual([{ label: 'HINDPETRO', url: 'https://www.bseindia.com/HINDPETRO.pdf', reason: `failed, retried next run: 403 blocked by www.hindustanpetroleum.com` }]);
    expect((await repo.listLinkPending()).map((d) => d.id)).toEqual([1, 2]);
  });

  it('companyHost is the URL host (one PoliteClient per company host)', () => {
    expect(companyHost(AP_URL)).toBe('www.adaniports.com');
  });
});
