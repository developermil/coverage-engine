import type { DocStatus, FilingRef } from '../sources/types.ts';
import type { DayMark, DiscoverRepo, MarkRepo } from './discover.ts';
import { MemoryJobLog } from './job-log.ts';

/** In-memory DiscoverRepo for tests; mirrors the (source, source_id) unique key. */
export class MemoryDiscoverRepo extends MemoryJobLog implements DiscoverRepo, MarkRepo {
  readonly documents: (FilingRef & { status: DocStatus })[] = [];
  readonly dayMarks = new Map<string, DayMark>(); // `${source}|${day}`

  async marks(source: string, fromDay: string): Promise<DayMark[]> {
    return [...this.dayMarks.entries()].filter(([k, m]) => k.startsWith(`${source}|`) && m.day >= fromDay).map(([, m]) => m);
  }

  async saveMarks(source: string, marks: DayMark[]): Promise<void> {
    for (const m of marks) this.dayMarks.set(`${source}|${m.day}`, m);
  }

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
