import type { DocType, FilingRef } from '../sources/types.ts';
import type { DiscoverRepo, JobRunResult } from './discover.ts';

/** In-memory DiscoverRepo for tests; mirrors the (source, source_id) unique key. */
export class MemoryDiscoverRepo implements DiscoverRepo {
  readonly documents: (FilingRef & { docType: DocType; status: 'discovered' })[] = [];
  readonly jobRuns: ({ id: number; stage: string } & Partial<JobRunResult>)[] = [];

  async insertDiscovered(refs: FilingRef[]): Promise<number> {
    let n = 0;
    for (const r of refs) {
      if (this.documents.some((d) => d.source === r.source && d.sourceId === r.sourceId)) continue;
      this.documents.push({ ...r, status: 'discovered' });
      n++;
    }
    return n;
  }
  async startJob(stage: string): Promise<number> {
    this.jobRuns.push({ id: this.jobRuns.length + 1, stage });
    return this.jobRuns.length;
  }
  async finishJob(id: number, result: JobRunResult): Promise<void> {
    Object.assign(this.jobRuns[id - 1]!, result);
  }
}
