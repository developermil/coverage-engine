import { MemoryJobLog } from './job-log.ts';
import type { XbrlDoc, XbrlFetchRepo, XbrlStatus } from './xbrl-fetch.ts';

type Row = XbrlDoc & { xbrlStatus: XbrlStatus | null; xbrlError: string | null };

/** In-memory XbrlFetchRepo for tests (every row is a RESULTS document not linked to another copy). */
export class MemoryXbrlFetchRepo extends MemoryJobLog implements XbrlFetchRepo {
  readonly rows: Row[] = [];

  add(doc: Omit<XbrlDoc, 'id'>): void {
    this.rows.push({ ...doc, id: this.rows.length + 1, xbrlStatus: null, xbrlError: null });
  }
  async listXbrlPending(): Promise<XbrlDoc[]> {
    return this.rows.filter((r) => r.xbrlStatus === null || r.xbrlStatus === 'failed').map(({ id, stockId, nseSymbol, bseCode, sector, url, filedAt }) => ({ id, stockId, nseSymbol, bseCode, sector, url, filedAt }));
  }
  async markXbrl(id: number, status: XbrlStatus, error: string | null): Promise<void> {
    Object.assign(this.rows[id - 1]!, { xbrlStatus: status, xbrlError: error });
  }
}
