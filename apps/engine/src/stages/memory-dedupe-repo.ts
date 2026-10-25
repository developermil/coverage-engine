import type { DedupeDoc, DedupeRepo } from './dedupe.ts';
import { MemoryJobLog } from './job-log.ts';

/** In-memory DedupeRepo for tests. */
export class MemoryDedupeRepo extends MemoryJobLog implements DedupeRepo {
  readonly docs: DedupeDoc[];

  constructor(docs: DedupeDoc[]) {
    super();
    this.docs = docs;
  }

  async listForDedupe(): Promise<DedupeDoc[]> {
    return this.docs.map((d) => ({ ...d }));
  }

  async setDupOf(changes: { id: number; dupOfId: number | null }[]): Promise<void> {
    for (const c of changes) this.docs.find((d) => d.id === c.id)!.dupOfId = c.dupOfId;
  }
}
