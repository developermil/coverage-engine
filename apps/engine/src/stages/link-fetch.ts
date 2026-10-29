import { createHash } from 'node:crypto';
import type { BlobStore } from '../blob/types.ts';
import { irPageUrl, irTranscriptPdf } from '../extract/ir-page.ts';
import { linkLetter } from '../extract/link-letter.ts';
import { pdfLinkUrls } from '../extract/pdf-links.ts';
import { HttpError, PoliteClient, RedirectError, SourceBlockedError, SourceCoolingError, type PoliteClientOptions } from '../sources/http.ts';
import type { JobLog, StageReport } from './job-log.ts';

/** A BSE or NSE (D79) TRANSCRIPT filing with a text layer, whose link outcome is not known yet (or failed). */
export interface LinkLetterDoc {
  id: number;
  stockId: number;
  source: string;
  sourceId: string;
  filedAt: Date;
  textRef: string;
  blobPath: string; // the letter PDF itself (its link annotations, D61)
}

/** transcript = the filing is the transcript itself; fetched = its linked PDF is stored; link_only = listed in the footer. */
export type LinkStatus = 'transcript' | 'fetched' | 'link_only' | 'failed';

export interface LinkFetchRepo extends JobLog {
  /**
   * `extracted`/`analysed` BSE and NSE (D79) TRANSCRIPT documents (not needs_ocr) whose link_status is null or failed, or
   * link_only with the reason `NO_PDF_URL: <urls>` (D106: not tried on the IR page yet), by id.
   */
  listLinkPending(): Promise<LinkLetterDoc[]>;
  markLink(id: number, status: LinkStatus, error: string | null): Promise<void>;
  /**
   * The fetched transcript as its own document (upsert on source + source_id): source 'link', source_id
   * `<letter source>:<letter source_id>`, same stock and filed_at, status fetched, link_of_id = the letter (D23).
   */
  addLinked(letter: LinkLetterDoc, d: { url: string; sha256: string; blobPath: string }): Promise<void>;
}

/** GETs a company's URL. One PoliteClient per host (D23); `requests` counts sends by host. `finalUrl` = after redirects. */
export interface LinkFetcher {
  get(url: string, accept?: string, maxRedirects?: number): Promise<{ body: Uint8Array; finalUrl: string }>;
  requests(): Record<string, number>;
}

export const companyHost = (url: string) => new URL(url).host;

/** The fetcher would not send the request (a redirect past the limit, to an exchange host or off http(s)): "link only". */
export class LinkRefusedError extends Error {}

/** D61 (session-11 Q3): HTTP redirects followed per fetch, each hop its own paced request. */
export const MAX_REDIRECTS = 3;
/** linkLetter's reason when a letter prints only company pages; D106 tries the IR page once for exactly this reason. */
export const NO_PDF_URL = 'no PDF URL on the company domain';
/** D106: redirects allowed for the IR page fetch (indusind.com → indusind.bank.in) and for the PDF taken from it. */
const IR_PAGE_REDIRECTS = 1;
const IR_PDF_REDIRECTS = 0;
const EXCHANGE = /(^|\.)(bseindia\.com|nseindia\.com)$/i;

/** The digest footer's reason for a letter whose transcript is not stored ("link only", D23); null = nothing to list. */
export function linkOnlyReason(status: string | null, error: string | null): string | null {
  if (status === 'link_only') return error ?? 'link only';
  if (status === 'failed') return `failed, retried next run: ${error ?? 'failed'}`;
  return null;
}

/** D23: one PoliteClient per company host, each ≤ 0.5 req/s with the configured honest UA; no cool-down (a 403 stops the run). */
export class PoliteLinkFetcher implements LinkFetcher {
  private readonly clients = new Map<string, PoliteClient>();
  private readonly opts: PoliteClientOptions;
  private readonly log: (m: string) => void;

  constructor(opts: PoliteClientOptions) {
    this.opts = { ...opts, redirects: 'manual' };
    this.log = opts.log ?? console.warn;
  }

  /**
   * Up to MAX_REDIRECTS hops (relative Locations resolved), each through the PoliteClient of its own host; a hop past the
   * limit, to an exchange host or off http(s) is refused unsent. No link inside a fetched body is ever followed.
   */
  async get(url: string, accept = 'application/pdf', maxRedirects = MAX_REDIRECTS): Promise<{ body: Uint8Array; finalUrl: string }> {
    let current = url;
    for (let hop = 0; ; hop++) {
      const host = companyHost(current);
      const client = this.clients.get(host) ?? new PoliteClient(this.opts);
      this.clients.set(host, client);
      try {
        const body = await client.get(current, { Accept: accept });
        if (hop) this.log(`links: ${url} → final host ${host} after ${hop} redirect${hop === 1 ? '' : 's'}`);
        return { body, finalUrl: current };
      } catch (err) {
        if (!(err instanceof RedirectError)) throw err;
        if (hop >= maxRedirects) throw new LinkRefusedError(`more than ${maxRedirects} redirect${maxRedirects === 1 ? '' : 's'} from ${url}`);
        const next = new URL(err.location, current);
        if (!/^https?:$/.test(next.protocol)) throw new LinkRefusedError(`redirect to a non-http URL refused: ${next.protocol} from ${url}`);
        if (EXCHANGE.test(next.hostname)) throw new LinkRefusedError(`redirect to exchange host ${next.host} refused: ${url}`);
        current = next.href;
      }
    }
  }

  requests(): Record<string, number> {
    return Object.fromEntries([...this.clients].map(([h, c]) => [h, c.requests(h)]));
  }
}

export interface LinkFetchReport extends StageReport {
  transcripts: number;
  linkOnly: number;
  failed: number;
  requests: Record<string, number>; // by company host
}

const isStop = (err: unknown) => err instanceof SourceBlockedError || err instanceof SourceCoolingError;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** A definite answer from the company's server (404, 410, …): the link is dead, so "link only". 5xx/network = failed, retried. */
const isDeadLink = (err: unknown) => err instanceof LinkRefusedError || (err instanceof HttpError && err.status >= 400 && err.status < 500);

/**
 * B-11b (D23, D79): each BSE or NSE TRANSCRIPT filing's extracted text is read once. A link letter's one printed PDF URL (linkLetter) is
 * fetched once, no other link followed; a PDF is stored by sha256 as its own TRANSCRIPT document (the extract stage takes it
 * from there) and the letter is marked fetched, so analyse reads the transcript, not the letter. No URL, several, a dead link
 * or a non-PDF answer: link_only with the reason (digest footer). A 5xx or network error is failed (retried next run, listed).
 * A 403 stops the run: the job is logged, then the error is thrown.
 */
export async function runLinkFetch(opts: {
  repo: LinkFetchRepo;
  blobs: BlobStore;
  fetcher: LinkFetcher;
  /** The letter PDF's link-annotation URLs (D61); default pdf.js via unpdf. */
  readLinks?: (pdf: Uint8Array) => Promise<string[]>;
  log?: (m: string) => void;
}): Promise<LinkFetchReport> {
  const { repo, blobs, fetcher, readLinks = pdfLinkUrls, log = console.warn } = opts;
  const jobRunId = await repo.startJob('links');
  const docs = await repo.listLinkPending();
  let nOut = 0;
  let transcripts = 0;
  let linkOnly = 0;
  const failures: string[] = [];
  let stop: unknown;
  for (const doc of docs) {
    try {
      const pages = JSON.parse(Buffer.from(await blobs.get(doc.textRef)).toString('utf8')) as string[];
      if (linkLetter(pages).kind === 'transcript') {
        await repo.markLink(doc.id, 'transcript', null);
        transcripts++;
        continue;
      }
      // D61: a letter's link annotations are one more source of candidates; an unreadable PDF leaves the printed text alone.
      let annotated: string[] = [];
      try {
        annotated = await readLinks(await blobs.get(doc.blobPath));
      } catch (err) {
        log(`links: #${doc.id} link annotations not read: ${message(err)}`);
      }
      const ll = linkLetter(pages, annotated);
      if (ll.kind === 'transcript') continue; // not reached: the pages alone decided that above
      const page = ll.kind === 'link_only' && ll.reason === NO_PDF_URL ? irPageUrl(ll.urls) : null;
      if (ll.kind === 'link_only' && !page) {
        const reason = ll.reason === NO_PDF_URL && ll.urls.length ? `${NO_PDF_URL} (no IR page to fetch)` : ll.reason; // D106: not relisted
        await repo.markLink(doc.id, 'link_only', ll.urls.length ? `${reason}: ${ll.urls.join(', ')}` : reason);
        linkOnly++;
        continue;
      }
      // D106: a letter that prints only a company IR page: that page once, then at most the one transcript PDF it links to
      let pdfUrl: string;
      if (ll.kind === 'link') pdfUrl = ll.url;
      else {
        let html: Uint8Array;
        let finalUrl: string;
        try {
          ({ body: html, finalUrl } = await fetcher.get(page!, 'text/html', IR_PAGE_REDIRECTS));
        } catch (err) {
          if (!isDeadLink(err) || isStop(err)) throw err;
          await repo.markLink(doc.id, 'link_only', `IR page: ${message(err)}`);
          linkOnly++;
          continue;
        }
        const found = irTranscriptPdf(Buffer.from(html).toString('utf8'), finalUrl, doc.filedAt);
        if (found.kind === 'none') {
          await repo.markLink(doc.id, 'link_only', `${found.reason} (page ${page})`);
          linkOnly++;
          continue;
        }
        pdfUrl = found.url;
      }
      const ir = ll.kind !== 'link';
      let bytes: Uint8Array;
      try {
        ({ body: bytes } = await fetcher.get(pdfUrl, 'application/pdf', ir ? IR_PDF_REDIRECTS : MAX_REDIRECTS));
      } catch (err) {
        if (!isDeadLink(err) || isStop(err)) throw err;
        await repo.markLink(doc.id, 'link_only', `${ir ? 'IR page PDF: ' : ''}${message(err)}`);
        linkOnly++;
        continue;
      }
      const head = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
      if (!head.startsWith('%PDF-')) {
        await repo.markLink(doc.id, 'link_only', `${ir ? 'IR page PDF: ' : ''}not a PDF (starts ${JSON.stringify(head)}): ${pdfUrl}`);
        linkOnly++;
        continue;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { path } = await blobs.put(sha256, bytes);
      await repo.addLinked(doc, { url: pdfUrl, sha256, blobPath: path });
      await repo.markLink(doc.id, 'fetched', null);
      nOut++;
    } catch (err) {
      await repo.markLink(doc.id, 'failed', message(err));
      failures.push(`#${doc.id}: ${message(err)}`);
      log(`links: #${doc.id} failed: ${message(err)}`);
      if (isStop(err)) {
        stop = err;
        break;
      }
    }
  }
  const result = { ok: failures.length === 0, nIn: docs.length, nOut, error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null };
  await repo.finishJob(jobRunId, result);
  if (stop) throw stop;
  return { jobRunId, ...result, transcripts, linkOnly, failed: failures.length, requests: fetcher.requests() };
}
