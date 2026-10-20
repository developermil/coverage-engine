import type { DocStatus, FilingRef } from '../sources/types.ts';
import type { DiscoverRepo } from './discover.ts';
import { MemoryJobLog } from './job-log.ts';

/** In-memory DiscoverRepo for tests; mirrors the (source, source_id) unique key. */
export class MemoryDiscoverRepo extends MemoryJobLog implements DiscoverRepo {
  readonly documents: (FilingRef & { status: DocStatus })[] = [];

  async upsertDiscovered(refs: FilingRef[]): Promise<{ inserted: number; reclassified: number }> {
    let inserted = 0;
    let reclassified = 0;
    for (const r of refs) {
      const existing = this.documents.find((d) => d.source === r.source && d.sourceId === r.sourceId);
      if (!existing) {
        this.documents.push({ ...r, status: 'discovered' });
        inserted++;
      } else if (existing.status === 'discovered' && existing.docType !== r.docType) {
        Object.assign(existing, { docType: r.docType });
        reclassified++;
      }
    }
    return { inserted, reclassified };
  }
}
