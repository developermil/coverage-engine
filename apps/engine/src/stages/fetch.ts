import { createHash } from 'node:crypto';
import type { BlobStore } from '../blob/types.ts';
import { RequestCapError } from '../sources/http.ts';
import type { DocType, FilingSource } from '../sources/types.ts';
import type { JobLog, JobRunResult, StageReport } from './job-log.ts';

/** Doc types the fetch stage never downloads: OTHER, and CONCALL_AUDIO until B-22 ships a prompt for it (D48). */
export const NOT_FETCHED: readonly DocType[] = ['OTHER', 'CONCALL_AUDIO'];
/** The doc types `listToFetch` leaves out: OTHER only when named with `ids` + `includeOther`. */
export const notFetched = (o: { ids?: number[]; includeOther?: boolean }): readonly DocType[] => (o.ids && o.includeOther ? ['CONCALL_AUDIO'] : NOT_FETCHED);

export interface FetchDoc {
  id: number;
  stockId: number;
  source: string;
  sourceId: string;
  docType: DocType;
  url: string;
  filedAt: Date;
}

export interface FetchRepo extends JobLog {
  /**
   * `discovered` documents whose doc_type is not in NOT_FETCHED, by id. With `first`, only those among the first N such
   * documents (any status), so repeated runs target the same set; without it, every one still to fetch. Documents linked
   * to another copy of the filing (B-19 dedupe) are left out unless `includeLinked`. With `ids`, only those documents, linked or not;
   * with `ids` and `includeOther`, a named OTHER document too (never CONCALL_AUDIO).
   */
  listToFetch(opts: { first?: number; includeLinked?: boolean; ids?: number[]; includeOther?: boolean }): Promise<FetchDoc[]>;
  markFetched(id: number, blob: { sha256: string; blobPath: string }): Promise<void>;
  markFailed(id: number, error: string): Promise<void>;
}

export interface FetchReport extends StageReport {
  failed: number;
  bytesDownloaded: number;
  bytesWritten: number;
  /** D90: documents of a source that is off (skipSources), left discovered for a later run. */
  skipped: number;
  /** D92: documents whose request a cap refused (nothing sent), left discovered for a later run. */
  notSent: number;
}

/** §1 Fetch+Store: download each document, store it by sha256 (one blob per sha256, D21), discovered → fetched | failed. */
export async function runFetch(opts: {
  repo: FetchRepo;
  sources: Record<string, FilingSource>;
  blobs: BlobStore;
  first?: number;
  includeLinked?: boolean;
  ids?: number[];
  /** With `ids` only: fetch named OTHER documents too (a one-off check, e.g. S41 #2783). */
  includeOther?: boolean;
  /** D90: sources that are off (e.g. BSE in the shadow run): their documents are not tried and stay discovered. */
  skipSources?: string[];
  log?: (msg: string) => void;
}): Promise<FetchReport> {
  const { repo, sources, blobs, skipSources = [], log = console.error } = opts;
  const jobRunId = await repo.startJob('fetch');
  const listed = await repo.listToFetch({ first: opts.first, includeLinked: opts.includeLinked, ids: opts.ids, includeOther: opts.includeOther });
  const docs = listed.filter((d) => !skipSources.includes(d.source));
  for (const src of skipSources) {
    const n = listed.filter((d) => d.source === src).length;
    if (n) log(`fetch: ${n} document(s) of source ${src} skipped (source off); they stay discovered`);
  }
  let nOut = 0;
  let bytesDownloaded = 0;
  let bytesWritten = 0;
  const failures: string[] = [];
  const notSent: { id: number; why: string }[] = [];
  for (const doc of docs) {
    try {
      const source = sources[doc.source];
      if (!source) throw new Error(`no FilingSource for "${doc.source}"`);
      const bytes = await source.download({ ...doc, title: '' });
      bytesDownloaded += bytes.length;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { path, written } = await blobs.put(sha256, bytes);
      bytesWritten += written;
      await repo.markFetched(doc.id, { sha256, blobPath: path });
      nOut++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof RequestCapError) {
        notSent.push({ id: doc.id, why: message }); // D92: nothing was sent; the document stays discovered
        continue;
      }
      await repo.markFailed(doc.id, message);
      failures.push(`#${doc.id}: ${message}`);
    }
  }
  if (notSent.length) log(`fetch: #${notSent[0]!.id} not sent (${notSent[0]!.why}); ${notSent.length} document(s) stay discovered for a later run`);
  const result: JobRunResult = {
    ok: failures.length === 0,
    nIn: docs.length,
    nOut,
    error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null,
  };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, failed: failures.length, bytesDownloaded, bytesWritten, skipped: listed.length - docs.length, notSent: notSent.length };
}
