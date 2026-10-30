import type { DocStatus } from '../sources/types.ts';
import { type FetchDoc, type FetchRepo, notFetched } from './fetch.ts';
import { MemoryJobLog } from './job-log.ts';

type Row = FetchDoc & { status: DocStatus; sha256: string | null; blobPath: string | null; error: string | null; dupOfId: number | null };

/** In-memory FetchRepo for tests. */
export class MemoryFetchRepo extends MemoryJobLog implements FetchRepo {
  readonly rows: Row[] = [];

  add(doc: Omit<FetchDoc, 'id'>): void {
    this.rows.push({ ...doc, id: this.rows.length + 1, status: 'discovered', sha256: null, blobPath: null, error: null, dupOfId: null });
  }
  async listToFetch({ first, includeLinked, ids, includeOther }: { first?: number; includeLinked?: boolean; ids?: number[]; includeOther?: boolean }): Promise<FetchDoc[]> {
    const skip = notFetched({ ids, includeOther });
    const candidates = this.rows
      .filter((r) => !skip.includes(r.docType) && (ids ? ids.includes(r.id) : includeLinked || r.dupOfId === null))
      .slice(0, first ?? Infinity);
    return candidates.filter((r) => r.status === 'discovered').map(({ id, stockId, source, sourceId, docType, url, filedAt }) => ({ id, stockId, source, sourceId, docType, url, filedAt }));
  }
  async markFetched(id: number, blob: { sha256: string; blobPath: string }): Promise<void> {
    Object.assign(this.rows[id - 1]!, { ...blob, status: 'fetched', error: null });
  }
  async markFailed(id: number, error: string): Promise<void> {
    Object.assign(this.rows[id - 1]!, { status: 'failed', error });
  }
}
