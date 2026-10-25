import type { DocStatus } from '../sources/types.ts';
import type { AnalyseDoc, AnalyseStageRepo } from './analyse.ts';
import { MemoryJobLog } from './job-log.ts';

type Row = AnalyseDoc & { status: DocStatus; error: string | null; pages: string[]; needsOcr: boolean };

/** In-memory AnalyseStageRepo for tests. */
export class MemoryAnalyseStageRepo extends MemoryJobLog implements AnalyseStageRepo {
  readonly rows: Row[] = [];

  add(doc: Omit<AnalyseDoc, 'id' | 'stockId'> & { stockId?: number; pages: string[]; needsOcr?: boolean }): void {
    const id = this.rows.length + 1;
    this.rows.push({ needsOcr: false, stockId: id, ...doc, id, status: 'extracted', error: null });
  }
  async listToAnalyse(docTypes: AnalyseDoc['docType'][]): Promise<AnalyseDoc[]> {
    return this.rows
      .filter((r) => (r.status === 'extracted' || r.status === 'analysed') && !r.needsOcr && docTypes.includes(r.docType))
      .map(({ id, stockId, sha256, docType, stock, filedAt, pageCount }) => ({ id, stockId, sha256, docType, stock, ...(filedAt && { filedAt }), ...(pageCount !== undefined && { pageCount }) }));
  }
  async textByPage(doc: AnalyseDoc): Promise<string[]> {
    return this.rows[doc.id - 1]!.pages;
  }
  async prevMetrics(): Promise<Record<string, unknown>> {
    return {};
  }
  async markAnalysed(sha256: string): Promise<void> {
    for (const r of this.rows.filter((x) => x.sha256 === sha256)) Object.assign(r, { status: 'analysed', error: null });
  }
  async markFailed(sha256: string, error: string): Promise<void> {
    for (const r of this.rows.filter((x) => x.sha256 === sha256)) Object.assign(r, { status: 'failed', error });
  }
}
