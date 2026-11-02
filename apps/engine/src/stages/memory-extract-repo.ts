import type { DocStatus, DocType } from '../sources/types.ts';
import type { ExtractDoc, ExtractedRow, ExtractRepo } from './extract.ts';
import { MemoryJobLog } from './job-log.ts';

type Row = { id: number; docType: DocType; sha256: string | null; blobPath: string | null; status: DocStatus; error: string | null; pages: number | null; extraction: Omit<ExtractedRow, 'pages'> | null };

/** In-memory ExtractRepo for tests. */
export class MemoryExtractRepo extends MemoryJobLog implements ExtractRepo {
  readonly rows: Row[] = [];

  add(doc: Pick<Row, 'docType' | 'sha256' | 'blobPath' | 'status'>): void {
    this.rows.push({ ...doc, id: this.rows.length + 1, error: null, pages: null, extraction: null });
  }
  async listToExtract(): Promise<ExtractDoc[]> {
    return this.rows
      .filter((r) => r.status === 'fetched' && r.sha256 && r.blobPath)
      .map(({ id, docType, sha256, blobPath }) => ({ id, docType, sha256: sha256!, blobPath: blobPath! }));
  }
  async markExtracted(id: number, { pages, ...extraction }: ExtractedRow): Promise<void> {
    Object.assign(this.rows[id - 1]!, { status: 'extracted', error: null, pages, extraction });
  }
  async markFailed(id: number, error: string): Promise<void> {
    Object.assign(this.rows[id - 1]!, { status: 'failed', error });
  }
  async resetFailed(): Promise<number[]> {
    const rows = this.rows.filter((r) => r.status === 'failed' && !r.extraction && r.sha256 && r.blobPath);
    for (const r of rows) r.status = 'fetched';
    return rows.map((r) => r.id);
  }
}
