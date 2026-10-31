import type { PrismaClient } from '@ce/db';
import type { BlobStore } from '../blob/types.ts';
import type { AnalyseDoc } from '../stages/analyse.ts';
import { PrismaAnalyseStageRepo } from '../stages/prisma-analyse-repo.ts';
import { EVAL_DOC_TYPES, type EvalDoc, type EvalRepo, quarterOf } from './eval.ts';

/** BFSI first (lenders, then insurers), then the general ones; the draft keeps the first 5 a quarter has. */
const METRIC_PRIORITY = ['nii', 'pat_owners', 'pat', 'gnpa_pct', 'nnpa_pct', 'interest_earned', 'revenue', 'ebitda', 'eps_diluted'];

/**
 * B-25: eval documents through the analyse stage's own repo, so text, page limits and prev metrics are exactly what
 * `ce run analyse` sends (needs_ocr and fetched link letters left out the same way).
 */
export class PrismaEvalRepo implements EvalRepo {
  private readonly db: PrismaClient;
  private readonly stage: PrismaAnalyseStageRepo;
  private docs: Promise<AnalyseDoc[]> | null = null;

  constructor(db: PrismaClient, blobs: BlobStore) {
    this.db = db;
    this.stage = new PrismaAnalyseStageRepo(db, blobs);
  }

  /** Every analysable document of the eval doc types, by id (one listing per run). */
  list(): Promise<AnalyseDoc[]> {
    this.docs ??= this.stage.listToAnalyse([...EVAL_DOC_TYPES]);
    return this.docs;
  }

  async doc(sha256: string): Promise<EvalDoc | null> {
    const d = (await this.list()).find((x) => x.sha256 === sha256);
    if (!d) return null;
    return { id: d.id, docType: d.docType, stock: d.stock, sector: d.sector, textByPage: await this.stage.textByPage(d), prevMetrics: await this.stage.prevMetrics(d) };
  }

  text(doc: AnalyseDoc): Promise<string[]> {
    return this.stage.textByPage(doc);
  }

  async metric(symbol: string, periodEnd: string, name: string): Promise<number | null> {
    const m = await this.db.metric.findFirst({ where: { stock: { nseSymbol: symbol }, periodEnd: new Date(`${periodEnd}T00:00:00Z`), metricName: name, method: 'xbrl' } });
    return m ? Number(m.value) : null;
  }

  /** Up to 5 stored XBRL values of the stock for the quarter the filing reports, in METRIC_PRIORITY order. */
  async metricsFor(stockId: number, filedAt: Date): Promise<Record<string, number>> {
    const rows = await this.db.metric.findMany({ where: { stockId, method: 'xbrl', periodEnd: new Date(`${quarterOf(filedAt)}T00:00:00Z`) } });
    const rank = (n: string) => (METRIC_PRIORITY.includes(n) ? METRIC_PRIORITY.indexOf(n) : METRIC_PRIORITY.length);
    return Object.fromEntries(rows.sort((a, b) => rank(a.metricName) - rank(b.metricName) || a.metricName.localeCompare(b.metricName)).slice(0, 5).map((m) => [m.metricName, Number(m.value)]));
  }

  /** Url of the stored document row and its stock's ISIN (for the top-50 filter). */
  async meta(ids: number[]): Promise<Map<number, { url: string; isin: string }>> {
    const rows = await this.db.document.findMany({ where: { id: { in: ids } }, select: { id: true, url: true, stock: { select: { isin: true } } } });
    return new Map(rows.map((r) => [r.id, { url: r.url, isin: r.stock.isin }]));
  }
}
