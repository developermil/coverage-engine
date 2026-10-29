import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BlobStore } from '../src/blob/types.ts';
import { HttpError, SourceBlockedError } from '../src/sources/http.ts';
import { companyHost, LinkRefusedError, PoliteLinkFetcher, runLinkFetch, type LinkFetcher } from '../src/stages/link-fetch.ts';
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
      return { body: b, finalUrl: url };
    },
    requests() {
      return Object.fromEntries([...new Set(sent.map(companyHost))].map((h) => [h, sent.filter((u) => companyHost(u) === h).length]));
    },
  };
}

async function setup(letters: Record<string, string | string[]>, source = 'bse') {
  const blobs = new MemoryBlobs();
  const repo = new MemoryLinkFetchRepo();
  for (const [symbol, text] of Object.entries(letters)) {
    const json = Buffer.from(JSON.stringify(Array.isArray(text) ? text : [text]));
    const { path } = await blobs.put(createHash('sha256').update(json).digest('hex'), json);
    const pdf = new TextEncoder().encode(`%PDF-1.4 letter ${symbol}`);
    const { path: blobPath } = await blobs.put(createHash('sha256').update(pdf).digest('hex'), pdf);
    repo.add({ stockId: repo.rows.length + 1, source, sourceId: `ann-${symbol}`, filedAt: new Date('2026-08-03T10:00:00Z'), url: `https://www.bseindia.com/${symbol}.pdf`, textRef: path, blobPath, label: symbol });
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

  it('a letter with 0 or ≥ 2 candidate URLs is not fetched and is listed (link only, with the reason); an IR page is tried once (D106)', async () => {
    const { blobs, repo } = await setup({ LT: LETTERS.LT, TWO: LETTERS.TWO });
    const f = fetcher({});
    const r = await runLinkFetch({ repo, blobs, fetcher: f });
    expect(f.sent).toEqual(['https://investors.larsentoubro.com/Transcripts-Archives.aspx']);
    expect(r).toMatchObject({ ok: true, nIn: 2, nOut: 0, linkOnly: 2 });
    expect(repo.rows.map((d) => [d.linkStatus, d.linkError])).toEqual([
      ['link_only', 'IR page: HTTP 404 from https://investors.larsentoubro.com/Transcripts-Archives.aspx'],
      ['link_only', '2 PDF URLs, none names a transcript: https://www.abc.co.in/a1.pdf, https://www.abc.co.in/b2.pdf'],
    ]);
    expect(await repo.listLinkOnly()).toEqual([
      { label: 'LT', url: 'https://www.bseindia.com/LT.pdf', reason: 'IR page: HTTP 404 from https://investors.larsentoubro.com/Transcripts-Archives.aspx' },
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
    expect(blobs.blobs.size).toBe(4); // the two letters (PDF + text) only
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

  describe('link annotations (session-11 Q1) and redirects (Q3)', () => {
    const CF = 'https://investors.coforge.com/hubfs/Coforge%20Limited%20Conference%20Call%20September%2014%202026_vf.pdf?hsLang=en';
    const SAFE = `https://ind01.safelinks.protection.outlook.com/?url=${encodeURIComponent(CF)}&data=05%7C02%7Csomeone%40coforge.com&reserved=0`;
    const NAME_ONLY = letter('Link: Coforge Limited Conference Call September 14 2026_vf.pdf');

    it('a letter that prints only a file name is fetched from its one annotated company PDF (SafeLinks unwrapped, Microsoft never asked)', async () => {
      const { blobs, repo } = await setup({ COFORGE: NAME_ONLY });
      const f = fetcher({ [CF]: PDF });
      const read: string[] = [];
      const readLinks = async (bytes: Uint8Array) => {
        read.push(Buffer.from(bytes).toString('latin1'));
        return ['http://www.coforge.com/', SAFE];
      };
      const r = await runLinkFetch({ repo, blobs, fetcher: f, readLinks });
      expect(read).toEqual(['%PDF-1.4 letter COFORGE']); // the letter's own PDF blob
      expect(f.sent).toEqual([CF]);
      expect(r).toMatchObject({ nOut: 1, linkOnly: 0, requests: { 'investors.coforge.com': 1 } });
      expect(repo.linked[0]).toMatchObject({ url: CF, linkOfId: 1 });
    });

    it('a full transcript is not opened for annotations', async () => {
      const page = `Moderator: good day. ${'Management remarks on growth. '.repeat(40)}`;
      const { blobs, repo } = await setup({ BEL: [page, page, page] });
      let calls = 0;
      const readLinks = async () => {
        calls++;
        return [];
      };
      await runLinkFetch({ repo, blobs, fetcher: fetcher({}), readLinks });
      expect(calls).toBe(0);
    });

    it('an unreadable letter PDF falls back to the printed text (no annotations)', async () => {
      const { blobs, repo } = await setup({ HINDPETRO: LETTERS.HINDPETRO });
      const readLinks = async (): Promise<string[]> => {
        throw new Error('bad xref');
      };
      const r = await runLinkFetch({ repo, blobs, fetcher: fetcher({ [HP_URL]: PDF }), readLinks, log: () => {} });
      expect(r).toMatchObject({ nOut: 1, failed: 0 });
    });

    it('a redirect refused by the fetcher (too many hops, exchange host) is "link only" with the reason', async () => {
      const { blobs, repo } = await setup({ HINDPETRO: LETTERS.HINDPETRO });
      const r = await runLinkFetch({ repo, blobs, fetcher: fetcher({ [HP_URL]: new LinkRefusedError(`more than 3 redirects from ${HP_URL}`) }) });
      expect(r).toMatchObject({ ok: true, linkOnly: 1 });
      expect(repo.rows[0]!.linkError).toBe(`more than 3 redirects from ${HP_URL}`);
    });

    /** A fake HTTP layer: url → [status, Location or body]. Records each send. */
    function http(routes: Record<string, [number, string]>) {
      const sent: { url: string; redirect: unknown }[] = [];
      const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        sent.push({ url, redirect: init?.redirect });
        const [status, v] = routes[url] ?? [404, ''];
        return status >= 300 && status < 400 ? new Response(null, { status, headers: { location: v } }) : new Response(v, { status });
      }) as typeof globalThis.fetch;
      return { sent, fetch };
    }
    const polite = (fetch: typeof globalThis.fetch, log: string[] = []) =>
      new PoliteLinkFetcher({ userAgent: 'test-ua', minIntervalMs: 0, retries: 0, backoffMs: 0, fetch, sleep: async () => {}, log: (m) => log.push(m) });

    it('follows up to 3 redirects (relative Location too), each hop a paced request on its own host; the final host is logged', async () => {
      const h = http({
        'https://a.co.in/t.pdf': [301, 'https://b.co.in/t.pdf'],
        'https://b.co.in/t.pdf': [302, '/files/t.pdf'],
        'https://b.co.in/files/t.pdf': [307, 'https://cdn.c.co.in/t.pdf'],
        'https://cdn.c.co.in/t.pdf': [200, '%PDF-1.7 ok'],
      });
      const log: string[] = [];
      const f = polite(h.fetch, log);
      const got = await f.get('https://a.co.in/t.pdf');
      expect(Buffer.from(got.body).toString()).toBe('%PDF-1.7 ok');
      expect(got.finalUrl).toBe('https://cdn.c.co.in/t.pdf');
      expect(h.sent.map((x) => x.url)).toEqual(['https://a.co.in/t.pdf', 'https://b.co.in/t.pdf', 'https://b.co.in/files/t.pdf', 'https://cdn.c.co.in/t.pdf']);
      expect(h.sent.every((x) => x.redirect === 'manual')).toBe(true);
      expect(f.requests()).toEqual({ 'a.co.in': 1, 'b.co.in': 2, 'cdn.c.co.in': 1 });
      expect(log).toContain('links: https://a.co.in/t.pdf → final host cdn.c.co.in after 3 redirects');
    });

    it('a 4th redirect is refused unsent', async () => {
      const h = http({
        'https://a.co.in/1': [301, 'https://a.co.in/2'],
        'https://a.co.in/2': [301, 'https://a.co.in/3'],
        'https://a.co.in/3': [301, 'https://a.co.in/4'],
        'https://a.co.in/4': [301, 'https://a.co.in/5'],
      });
      await expect(polite(h.fetch).get('https://a.co.in/1')).rejects.toThrow(LinkRefusedError);
      expect(h.sent).toHaveLength(4); // the 5th URL is never asked
    });

    it('a redirect to an exchange host or to a non-http URL is refused unsent', async () => {
      const h = http({ 'https://a.co.in/t.pdf': [302, 'https://www.bseindia.com/x.pdf'], 'https://a.co.in/u.pdf': [302, 'ftp://a.co.in/u.pdf'] });
      await expect(polite(h.fetch).get('https://a.co.in/t.pdf')).rejects.toThrow(/exchange host www\.bseindia\.com refused/);
      await expect(polite(h.fetch).get('https://a.co.in/u.pdf')).rejects.toThrow(LinkRefusedError);
      expect(h.sent.map((x) => x.url)).toEqual(['https://a.co.in/t.pdf', 'https://a.co.in/u.pdf']);
    });
  });

  describe('NSE transcript link letters (D79, refines D23)', () => {
    // Page-1 text of two real NSE filings, copied from the ce_nse26 blob store (test/fixtures/letters/README.md).
    const fixture = (name: string) => JSON.parse(readFileSync(new URL(`fixtures/letters/${name}`, import.meta.url), 'utf8')) as string[];

    it('reads NSE letters with the same D23 rules: ABCAPITAL #181 and ICICIBANK #1143 print IR pages only → one IR page each (D106), link only when it 404s', async () => {
      const { blobs, repo } = await setup({ ABCAPITAL: fixture('nse-abcapital-181.json'), ICICIBANK: fixture('nse-icicibank-1143.json') }, 'nse');
      const f = fetcher({});
      const r = await runLinkFetch({ repo, blobs, fetcher: f, readLinks: async () => [] });
      expect(r).toMatchObject({ ok: true, nIn: 2, nOut: 0, linkOnly: 2, transcripts: 0 });
      expect(f.sent).toEqual(['https://www.adityabirlacapital.com/investor-relations/quarterly-results', 'https://www.icici.bank.in/about-us/qfr']); // the cut 'news-' URL is skipped
      expect(repo.rows.map((d) => [d.linkStatus, d.linkError])).toEqual([
        ['link_only', 'IR page: HTTP 404 from https://www.adityabirlacapital.com/investor-relations/quarterly-results'],
        ['link_only', 'IR page: HTTP 404 from https://www.icici.bank.in/about-us/qfr'],
      ]);
      expect(await repo.listLinkPending()).toEqual([]); // tried once: not relisted
    });

    it('fetches an NSE letter\'s one company PDF; the stored transcript\'s source names the NSE filing', async () => {
      const { blobs, repo } = await setup({ HINDPETRO: LETTERS.HINDPETRO }, 'nse');
      const f = fetcher({ [HP_URL]: PDF });
      const r = await runLinkFetch({ repo, blobs, fetcher: f, readLinks: async () => [] });
      expect(r).toMatchObject({ nOut: 1, requests: { 'www.hindustanpetroleum.com': 1 } });
      expect(repo.linked[0]).toMatchObject({ sourceId: 'nse:ann-HINDPETRO', linkOfId: 1, url: HP_URL });
    });

    it('a letter that points to an exchange host (printed or annotated) is refused: link only, nothing sent', async () => {
      const NSE_PDF = 'https://nsearchives.nseindia.com/corporate/ABC_Transcript.pdf';
      const { blobs, repo } = await setup({ ABC: letter(`The transcript is available at ${NSE_PDF}`), DEF: letter('Transcript: see link.') }, 'nse');
      const f = fetcher({ [NSE_PDF]: PDF, 'https://www.bseindia.com/x/DEF_Transcript.pdf': PDF });
      const readLinks = async (pdf: Uint8Array) => (Buffer.from(pdf).toString('latin1').includes('DEF') ? ['https://www.bseindia.com/x/DEF_Transcript.pdf'] : []);
      const r = await runLinkFetch({ repo, blobs, fetcher: f, readLinks });
      expect(r).toMatchObject({ nOut: 0, linkOnly: 2 });
      expect(f.sent).toEqual([]);
      expect(repo.rows.map((d) => d.linkError)).toEqual(['no PDF URL on the company domain', 'no PDF URL on the company domain']);
    });
  });
});

describe('D106: a letter that prints only a company IR page (INDUSINDBK #2689, 27 Oct)', () => {
  const PAGE = 'https://www.indusind.com/in/en/investors/investor-landing.html';
  const FINAL = 'https://www.indusind.bank.in/in/en/investors/investor-landing.html';
  const T = 'https://www.indusind.bank.in/content/dam/indusind-corporate/investors/QuarterFinancialResults/FY2026-2027/Quarter2/Analyst-Call-Transcript-Q2FY27.pdf';
  const html = readFileSync(new URL('./fixtures/links/indusind-investor-landing-20261029.html', import.meta.url));
  const LETTER = letter(`The transcript is available on www.indusind.bank.in and at ${PAGE}`);

  it('fetches the page once (≤ 1 redirect) and the one Q2FY27 transcript PDF (0 redirects); stored like any linked transcript', async () => {
    const { blobs, repo } = await setup({ INDUSINDBK: LETTER }, 'nse');
    repo.rows[0]!.filedAt = new Date('2026-10-27T11:26:00+05:30');
    const calls: [string, string | undefined, number | undefined][] = [];
    const f: LinkFetcher = {
      async get(url, accept, maxRedirects) {
        calls.push([url, accept, maxRedirects]);
        if (url === PAGE) return { body: new Uint8Array(html), finalUrl: FINAL };
        if (url === T) return { body: PDF, finalUrl: T };
        throw new HttpError(404, url, `HTTP 404 from ${url}`);
      },
      requests: () => ({}),
    };
    const r = await runLinkFetch({ repo, blobs, fetcher: f, readLinks: async () => [] });
    expect(calls).toEqual([[PAGE, 'text/html', 1], [T, 'application/pdf', 0]]);
    expect(r).toMatchObject({ ok: true, nOut: 1, linkOnly: 0 });
    expect(repo.rows[0]).toMatchObject({ linkStatus: 'fetched', linkError: null });
    expect(repo.linked[0]).toMatchObject({ sourceId: 'nse:ann-INDUSINDBK', linkOfId: 1, url: T });
  });

  it('a stored link-only letter of that kind is read again once; with no transcript for the quarter it stays link only with the reason', async () => {
    const { blobs, repo } = await setup({ INDUSINDBK: LETTER }, 'nse');
    Object.assign(repo.rows[0]!, { filedAt: new Date('2027-01-25T10:00:00+05:30'), linkStatus: 'link_only', linkError: `no PDF URL on the company domain: www.indusind.bank.in, ${PAGE}` });
    const f: LinkFetcher = { get: async () => ({ body: new Uint8Array(html), finalUrl: FINAL }), requests: () => ({}) };
    const r = await runLinkFetch({ repo, blobs, fetcher: f, readLinks: async () => [] });
    expect(r).toMatchObject({ nIn: 1, nOut: 0, linkOnly: 1 });
    expect(repo.rows[0]!.linkError).toBe(`IR page: no transcript PDF for Q3FY27 on www.indusind.bank.in (page ${PAGE})`);
    expect(await repo.listLinkPending()).toEqual([]);
  });

  it('a letter whose company URLs are bare hosts only is not relisted', async () => {
    const { blobs, repo } = await setup({ X: letter('see www.abc.in') }, 'nse');
    await runLinkFetch({ repo, blobs, fetcher: fetcher({}), readLinks: async () => [] });
    expect(repo.rows[0]!.linkError).toBe('no PDF URL on the company domain (no IR page to fetch): www.abc.in');
    expect(await repo.listLinkPending()).toEqual([]);
  });
});
