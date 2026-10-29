import { MemoryJobLog } from './job-log.ts';
import type { OcrDoc, OcrRepo, OcrStored } from './ocr.ts';

type Row = { id: number; textByPage: string[]; filedAt: Date; stored?: OcrStored };

/** In-memory OcrRepo for tests. */
export class MemoryOcrRepo extends MemoryJobLog implements OcrRepo {
  readonly rows = new Map<number, Row>();

  add(row: Row): void {
    this.rows.set(row.id, row);
  }
  async listToOcr(ids?: number[]): Promise<OcrDoc[]> {
    return [...this.rows.values()]
      .filter((r) => (ids ? ids.includes(r.id) : !r.stored))
      .map((r) => ({ id: r.id, label: `#${r.id}`, filedAt: r.filedAt }));
  }
  async pdf(): Promise<Uint8Array> {
    return new Uint8Array();
  }
  async textByPage(doc: OcrDoc): Promise<string[]> {
    return this.rows.get(doc.id)!.textByPage;
  }
  async store(id: number, s: OcrStored): Promise<void> {
    this.rows.get(id)!.stored = s;
  }
}
