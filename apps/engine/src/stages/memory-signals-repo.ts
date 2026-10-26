import type { MetricRow } from '../metrics/repo.ts';
import { MemoryJobLog } from './job-log.ts';
import type { NewSignal, SignalAnalysis, SignalsRepo } from './signals.ts';

/** In-memory SignalsRepo for tests. */
export class MemorySignalsRepo extends MemoryJobLog implements SignalsRepo {
  readonly analyses: (SignalAnalysis & { pages: string[] })[] = [];
  readonly stocks: { id: number; label: string }[] = [];
  readonly metrics: MetricRow[] = [];
  readonly links = new Map<number, { docId: number; url: string }>();
  readonly rows: NewSignal[] = [];
  readonly flagged: { docId: number; reason: string }[] = [];

  async listAnalyses(): Promise<SignalAnalysis[]> {
    return this.analyses.map(({ analysisId, stockId, docId, docSha256, url, output, stock }) => ({ analysisId, stockId, docId, docSha256, url, output, ...(stock && { stock }) }));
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
  async flagDocument(docId: number, reason: string): Promise<void> {
    this.flagged.push({ docId, reason });
  }
  async insertSignals(rows: NewSignal[]): Promise<number> {
    const fresh = rows.filter((r) => !this.rows.some((x) => x.dedupeKey === r.dedupeKey));
    this.rows.push(...fresh);
    return fresh.length;
  }
}
