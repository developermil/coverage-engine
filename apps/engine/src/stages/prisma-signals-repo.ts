import { RULE_INPUTS } from '../signals/rules/index.ts';
import type { PrismaClient } from '@ce/db';
import type { BlobStore } from '../blob/types.ts';
import type { MetricRow, StoredMetricName } from '../metrics/repo.ts';
import type { QualRow } from '../signals/merge.ts';
import { type NewSignal, type SignalAnalysis, type SignalsRepo, softDiffers, softPayload, type SoftSync, type StoredQualKey } from './signals.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'jobRun' | 'analysis' | 'document' | 'stock' | 'metric' | 'signal' | '$transaction'>;
const DAY = 86_400_000;
/** SEBI LODR: results within 45 days of the quarter end, Q4 within 60. */
const REPORTED_WITHIN_DAYS = 60;

export class PrismaSignalsRepo extends PrismaJobLog implements SignalsRepo {
  protected declare readonly db: Db;
  private readonly blobs: BlobStore;
  private readonly textRefs = new Map<number, string>();
  /** D101: per prompt id, the version in the prompt registry; a stored analysis of a later version is not read (rollback = revert the YAML). */
  private readonly maxVersion: ReadonlyMap<string, number>;

  constructor(db: Db, blobs: BlobStore, maxVersion: ReadonlyMap<string, number> = new Map()) {
    super(db);
    this.blobs = blobs;
    this.maxVersion = maxVersion;
  }

  /** Per (doc bytes, prompt) the highest version up to the registry's (latest row on a tie), once per stock holding those bytes (D21). */
  async listAnalyses(opts: { stockIds?: number[]; docSha256?: string } = {}): Promise<SignalAnalysis[]> {
    const rows = await this.db.analysis.findMany({
      where: { scope: 'core', ...(opts.docSha256 && { docSha256: opts.docSha256 }) },
      orderBy: [{ promptVersion: 'desc' }, { id: 'desc' }],
    });
    const latest = new Map<string, (typeof rows)[number]>();
    for (const a of rows) {
      if (a.promptVersion > (this.maxVersion.get(a.promptId) ?? Infinity)) continue;
      if (!latest.has(`${a.docSha256}|${a.promptId}`)) latest.set(`${a.docSha256}|${a.promptId}`, a);
    }
    const out: SignalAnalysis[] = [];
    for (const a of [...latest.values()].sort((x, y) => x.id - y.id)) {
      const docs = await this.db.document.findMany({
        where: { sha256: a.docSha256, extraction: { isNot: null }, ...(opts.stockIds && { stockId: { in: opts.stockIds } }) },
        include: { extraction: true, stock: { select: { nseSymbol: true, bseCode: true, isin: true, sector: true } } },
        orderBy: { id: 'asc' },
      });
      const seen = new Set<number>();
      for (const d of docs) {
        if (seen.has(d.stockId)) continue;
        seen.add(d.stockId);
        this.textRefs.set(d.id, d.extraction!.textRef);
        out.push({ analysisId: a.id, stockId: d.stockId, docId: d.id, docSha256: a.docSha256, url: d.url, output: a.output, stock: { nseSymbol: d.stock.nseSymbol, bseCode: d.stock.bseCode, isin: d.stock.isin }, sector: d.stock.sector });
      }
    }
    return out;
  }

  async textByPage(a: SignalAnalysis): Promise<string[]> {
    return JSON.parse(Buffer.from(await this.blobs.get(this.textRefs.get(a.docId)!)).toString('utf8')) as string[];
  }

  async listStocks(opts: { stockIds?: number[] } = {}): Promise<{ id: number; label: string }[]> {
    const rows = await this.db.stock.findMany({ where: { active: true, ...(opts.stockIds && { id: { in: opts.stockIds } }) }, orderBy: { id: 'asc' } });
    return rows.map((s) => ({ id: s.id, label: s.nseSymbol ?? s.bseCode ?? s.isin }));
  }

  async listMetrics(stockId: number): Promise<MetricRow[]> {
    const rows = await this.db.metric.findMany({ where: { stockId, metricName: { in: RULE_INPUTS } } });
    return rows.map((r) => ({ stockId: r.stockId, periodEnd: r.periodEnd, metricName: r.metricName as StoredMetricName, value: Number(r.value), unit: r.unit, sourceDocId: r.sourceDocId, method: r.method }));
  }

  async resultsLink(stockId: number, periodEnd: string): Promise<{ docId: number; url: string } | null> {
    const end = new Date(`${periodEnd}T00:00:00+05:30`);
    const d = await this.db.document.findFirst({
      where: { stockId, docType: 'RESULTS', filedAt: { gt: end, lte: new Date(end.getTime() + (REPORTED_WITHIN_DAYS + 1) * DAY) } },
      orderBy: { filedAt: 'asc' },
    });
    return d ? { docId: d.id, url: d.url } : null;
  }

  async flagDocument(docId: number, reason: string): Promise<void> {
    await this.db.document.update({ where: { id: docId }, data: { error: reason } });
  }

  async clearMismatch(docId: number): Promise<boolean> {
    const { count } = await this.db.document.updateMany({ where: { id: docId, error: { startsWith: 'stock_mismatch' } }, data: { error: null } });
    return count > 0;
  }

  async listQual(): Promise<(QualRow & { dupOfId: number | null })[]> {
    const rows = await this.db.signal.findMany({ where: { kind: 'qual', retiredAt: null }, orderBy: { id: 'asc' } });
    const ev = (r: (typeof rows)[number]) => (r.evidence ?? {}) as { doc_id?: number | null; page?: number | null; quote?: string | null };
    const docIds = [...new Set(rows.map((r) => ev(r).doc_id).filter((id): id is number => typeof id === 'number'))];
    const docs = new Map((await this.db.document.findMany({ where: { id: { in: docIds } }, select: { id: true, docType: true, filedAt: true } })).map((d) => [d.id, d]));
    return rows.map((r) => {
      const e = ev(r);
      const doc = typeof e.doc_id === 'number' ? docs.get(e.doc_id) : undefined;
      return {
        id: r.id, stockId: r.stockId, ruleId: r.ruleId, severity: r.severity, page: e.page ?? null, quote: e.quote ?? null,
        docId: e.doc_id ?? null, docType: doc?.docType ?? null, filedAt: doc?.filedAt ?? null, dupOfId: r.dupOfId,
      };
    });
  }

  async setSignalDupOf(changes: { id: number; dupOfId: number | null }[]): Promise<void> {
    await this.db.$transaction(changes.map((c) => this.db.signal.update({ where: { id: c.id }, data: { dupOfId: c.dupOfId } })));
  }

  async listQualKeys(): Promise<StoredQualKey[]> {
    const rows = await this.db.signal.findMany({ where: { kind: 'qual', dedupeKey: { not: null } }, select: { dedupeKey: true, detectedAt: true, retiredAt: true } });
    return rows.map((r) => ({ dedupeKey: r.dedupeKey!, detectedAt: r.detectedAt, retired: r.retiredAt !== null }));
  }

  async setRetired(keys: string[], at: Date | null): Promise<void> {
    if (keys.length) await this.db.signal.updateMany({ where: { dedupeKey: { in: keys } }, data: { retiredAt: at } });
  }

  async syncSoft(rows: SoftSync[]): Promise<number> {
    if (!rows.length) return 0;
    const byKey = new Map(rows.map((r) => [r.dedupeKey, r]));
    const stored = await this.db.signal.findMany({ where: { kind: 'qual', dedupeKey: { in: [...byKey.keys()] } }, select: { id: true, dedupeKey: true, severity: true, score: true, payload: true } });
    const changes = stored.flatMap((s) => {
      const r = byKey.get(s.dedupeKey!)!;
      const payload = (s.payload ?? {}) as Record<string, unknown>;
      return softDiffers({ severity: s.severity, score: s.score, payload }, r) ? [{ id: s.id, severity: r.severity, score: r.score, payload: softPayload(payload, r.soft) }] : [];
    });
    if (changes.length) await this.db.$transaction(changes.map((c) => this.db.signal.update({ where: { id: c.id }, data: { severity: c.severity, score: c.score, payload: c.payload as object } })));
    return changes.length;
  }

  async insertSignals(rows: NewSignal[]): Promise<number> {
    if (!rows.length) return 0;
    const { count } = await this.db.signal.createMany({
      data: rows.map((r) => ({ dedupeKey: r.dedupeKey, stockId: r.stockId, ruleId: r.ruleId, kind: r.kind, severity: r.severity, score: r.score, payload: r.payload as object, evidence: r.evidence, ...(r.detectedAt && { detectedAt: r.detectedAt }) })),
      skipDuplicates: true, // UNIQUE(dedupe_key)
    });
    return count;
  }
}
