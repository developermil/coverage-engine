import { MemoryJobLog } from './job-log.ts';
import { linkOnlyReason, type LinkFetchRepo, type LinkLetterDoc, type LinkStatus, NO_PDF_URL } from './link-fetch.ts';

type Row = LinkLetterDoc & { url: string; label: string; linkStatus: LinkStatus | null; linkError: string | null };
type Linked = { linkOfId: number; stockId: number; source: string; sourceId: string; docType: 'TRANSCRIPT'; url: string; sha256: string; blobPath: string; status: 'fetched' };

/** In-memory LinkFetchRepo for tests (every row is an extracted BSE or NSE TRANSCRIPT document). */
export class MemoryLinkFetchRepo extends MemoryJobLog implements LinkFetchRepo {
  readonly rows: Row[] = [];
  readonly linked: Linked[] = [];

  add(doc: Omit<Row, 'id' | 'linkStatus' | 'linkError'>): void {
    this.rows.push({ ...doc, id: this.rows.length + 1, linkStatus: null, linkError: null });
  }
  async listLinkPending(): Promise<LinkLetterDoc[]> {
    return this.rows
      .filter((r) => r.linkStatus === null || r.linkStatus === 'failed' || (r.linkStatus === 'link_only' && !!r.linkError?.startsWith(`${NO_PDF_URL}:`))) // D106
      .map(({ id, stockId, source, sourceId, filedAt, textRef, blobPath }) => ({ id, stockId, source, sourceId, filedAt, textRef, blobPath }));
  }
  async markLink(id: number, status: LinkStatus, error: string | null): Promise<void> {
    Object.assign(this.rows[id - 1]!, { linkStatus: status, linkError: error });
  }
  async addLinked(letter: LinkLetterDoc, d: { url: string; sha256: string; blobPath: string }): Promise<void> {
    const sourceId = `${letter.source}:${letter.sourceId}`;
    const row: Linked = { linkOfId: letter.id, stockId: letter.stockId, source: 'link', sourceId, docType: 'TRANSCRIPT', ...d, status: 'fetched' };
    const i = this.linked.findIndex((x) => x.sourceId === sourceId);
    if (i >= 0) this.linked[i] = row;
    else this.linked.push(row);
  }
  /** The digest footer's "transcript link only" list (same rule as the Prisma digest repo). */
  async listLinkOnly(): Promise<{ label: string; url: string; reason: string }[]> {
    return this.rows.flatMap((r) => {
      const reason = linkOnlyReason(r.linkStatus, r.linkError);
      return reason === null ? [] : [{ label: r.label, url: r.url, reason }];
    });
  }
}
