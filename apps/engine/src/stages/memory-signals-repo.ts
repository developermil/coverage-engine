import type { MetricRow } from '../metrics/repo.ts';
import type { QualRow } from '../signals/merge.ts';
import { MemoryJobLog } from './job-log.ts';
import { type NewSignal, type SignalAnalysis, type SignalsRepo, softDiffers, softPayload, type SoftSync, type StoredQualKey } from './signals.ts';

/** In-memory SignalsRepo for tests. */
export class MemorySignalsRepo extends MemoryJobLog implements SignalsRepo {
  readonly analyses: (SignalAnalysis & { pages: string[] })[] = [];
  readonly stocks: { id: number; label: string }[] = [];
  readonly metrics: MetricRow[] = [];
  readonly links = new Map<number, { docId: number; url: string }>();
  readonly rows: NewSignal[] = [];
  readonly flagged: { docId: number; reason: string }[] = [];

  async listAnalyses(): Promise<SignalAnalysis[]> {
    return this.analyses.map(({ analysisId, stockId, docId, docSha256, url, output, stock, sector }) => ({ analysisId, stockId, docId, docSha256, url, output, ...(stock && { stock }), ...(sector && { sector }) }));
  }
  async textByPage(a: SignalAnalysis): Promise<string[]> {
    return this.analyses.find((x) => x.analysisId === a.analysisId)!.pages;
  }
  async listStocks() {
    return this.stocks;
  }
  async listMetrics(stockId: number): Promise<MetricRow[]> {
    return this.metrics.filter((m) => m.stockId === stockId);
  }
  async resultsLink(stockId: number) {
    return this.links.get(stockId) ?? null;
  }
  /** document.error by doc id (only what a test sets or the stage flags). */
  readonly docErrors = new Map<number, string>();

  async flagDocument(docId: number, reason: string): Promise<void> {
    this.flagged.push({ docId, reason });
    this.docErrors.set(docId, reason);
  }
  async clearMismatch(docId: number): Promise<boolean> {
    if (!this.docErrors.get(docId)?.startsWith('stock_mismatch')) return false;
    return this.docErrors.delete(docId);
  }
  /** Stored qual rows the D91 merge reads (only what a test sets). */
  readonly qual: (QualRow & { dupOfId: number | null })[] = [];

  async listQual() {
    return this.qual.map((r) => ({ ...r }));
  }
  async setSignalDupOf(changes: { id: number; dupOfId: number | null }[]): Promise<void> {
    for (const c of changes) this.qual.find((r) => r.id === c.id)!.dupOfId = c.dupOfId;
  }
  /** D101: retired_at by dedupe key (only what the stage sets). */
  readonly retiredAt = new Map<string, Date>();
  /** detected_at of each inserted row: its own detectedAt, else `now` at insert. */
  readonly detectedAt = new Map<string, Date>();
  now = () => new Date();

  async listQualKeys(): Promise<StoredQualKey[]> {
    return this.rows.filter((r) => r.kind === 'qual').map((r) => ({ dedupeKey: r.dedupeKey, detectedAt: this.detectedAt.get(r.dedupeKey)!, retired: this.retiredAt.has(r.dedupeKey) }));
  }
  async setRetired(keys: string[], at: Date | null): Promise<void> {
    for (const k of keys) {
      if (at) this.retiredAt.set(k, at);
      else this.retiredAt.delete(k);
    }
  }
  async syncSoft(rows: SoftSync[]): Promise<number> {
    let n = 0;
    for (const r of rows) {
      const stored = this.rows.find((x) => x.dedupeKey === r.dedupeKey);
      if (!stored || !softDiffers(stored, r)) continue;
      Object.assign(stored, { severity: r.severity, score: r.score, payload: softPayload(stored.payload, r.soft) });
      n++;
    }
    return n;
  }
  async insertSignals(rows: NewSignal[]): Promise<number> {
    const fresh = rows.filter((r) => !this.rows.some((x) => x.dedupeKey === r.dedupeKey));
    this.rows.push(...fresh);
    for (const r of fresh) this.detectedAt.set(r.dedupeKey, r.detectedAt ?? this.now());
    return fresh.length;
  }
}
