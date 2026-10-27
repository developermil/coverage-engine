import { createHash } from 'node:crypto';
import type { MetricRow } from '../metrics/repo.ts';
import type { SignalsConfig } from '../signals/pat-surprise.ts';
import { quantRules } from '../signals/rules/index.ts';
import { stockMismatch, type StockIdentity } from '../signals/doc-identity.ts';
import { mergeQualDuplicates, type QualRow } from '../signals/merge.ts';
import { CoreSignalsSchema, normaliseForMatch, verifyQuotes } from '../signals/qual.ts';
import type { JobLog, JobRunResult, StageReport } from './job-log.ts';

/** One analysis to read qual signals from: the latest prompt version per (doc bytes, prompt, stock). */
export interface SignalAnalysis {
  analysisId: number;
  stockId: number;
  docId: number;
  docSha256: string;
  url: string;
  output: unknown;
  /** The stock the document is stored under; when given, page 1 is checked against it (D72). */
  stock?: StockIdentity;
}

/** A signal row to insert; `dedupeKey` is UNIQUE, so a re-run inserts nothing it already wrote. */
export interface NewSignal {
  dedupeKey: string;
  stockId: number;
  ruleId: string;
  kind: 'quant' | 'qual';
  severity: number;
  score: number;
  payload: Record<string, unknown>;
  evidence: { doc_id: number | null; url: string; page: number | null; quote: string | null; model_quote?: string };
}

export interface SignalsRepo extends JobLog {
  listAnalyses(): Promise<SignalAnalysis[]>;
  textByPage(a: SignalAnalysis): Promise<string[]>;
  listStocks(): Promise<{ id: number; label: string }[]>;
  /** Metric rows of one stock the quant rules read (RULE_INPUTS), any method; the stage keeps only xbrl/computed (D5). */
  listMetrics(stockId: number): Promise<MetricRow[]>;
  /** The RESULTS filing that reported the quarter ending `periodEnd`, for the card link. */
  resultsLink(stockId: number, periodEnd: string): Promise<{ docId: number; url: string } | null>;
  /** D72: marks a document whose first page names another company (document.error; status unchanged). */
  flagDocument(docId: number, reason: string): Promise<void>;
  /** D88: clears document.error when it is a stock_mismatch the current check no longer finds; true if one was cleared. */
  clearMismatch(docId: number): Promise<boolean>;
  /** Inserts, skipping rows whose dedupeKey exists; returns the number inserted. */
  insertSignals(rows: NewSignal[]): Promise<number>;
  /** D91: every stored qual signal with its filing (doc type, filed at) and its current dup_of_id. */
  listQual(): Promise<(QualRow & { dupOfId: number | null })[]>;
  setSignalDupOf(changes: { id: number; dupOfId: number | null }[]): Promise<void>;
}

export interface SignalsReport extends StageReport {
  inserted: number;
  qual: number;
  quant: number;
  droppedQual: number;
  /** D72: documents whose qual signals were skipped because page 1 names another company. */
  flaggedDocs: number;
  /** D88: documents whose older stock_mismatch flag was cleared because page 1 now matches. */
  unflaggedDocs: number;
  /** D91: qual rows newly marked dup_of another (same fact) this run, in total and per stock id. */
  merged: number;
  mergedStocks: Record<number, number>;
  rows: NewSignal[];
}

/** D44: keyed on the document's bytes and the quote, not the analysis, so a prompt version bump citing the same passage adds nothing. */
const qualKey = (a: SignalAnalysis, type: string, quote: string) =>
  `${a.stockId}:qual:${a.docSha256}:${type}:${createHash('sha1').update(normaliseForMatch(quote)).digest('hex')}`;

/** D5: numbers that trigger quant signals come only from XBRL or values computed from it, never from the LLM. */
const RULE_METHODS: ReadonlySet<MetricRow['method']> = new Set(['xbrl', 'computed']);

/**
 * spec §5 Signals (B-16c, lifted out of demo.ts). Qual: each analysis's `qual_signals`, checked against the core schema,
 * kept only if the D37/D38 matcher finds the quote on its page (the stored quote is filing text). Quant: the B-13a rules (D45) on
 * XBRL/computed metrics only. Analysis output is never read for numbers. nOut = rows inserted this run.
 */
export async function runSignals(opts: { repo: SignalsRepo; config: SignalsConfig; log?: (msg: string) => void }): Promise<SignalsReport> {
  const { repo, log = console.error } = opts;
  const jobRunId = await repo.startJob('signals');
  const rows: NewSignal[] = [];
  let droppedQual = 0;
  const flagged = new Set<number>();
  const checked = new Set<number>();
  let unflagged = 0;
  const failures: string[] = [];

  for (const a of await repo.listAnalyses()) {
    const raw = (a.output as { qual_signals?: unknown } | null)?.qual_signals ?? [];
    const parsed = CoreSignalsSchema.safeParse(raw);
    if (!parsed.success) {
      log(`signals: analysis ${a.analysisId}: qual_signals invalid, skipped`);
      continue;
    }
    if (!parsed.data.length) continue;
    try {
      const pages = await repo.textByPage(a);
      const mismatch = a.stock ? stockMismatch(pages[0] ?? '', a.stock) : null;
      if (mismatch) {
        log(`signals: doc ${a.docId}: ${mismatch}; ${parsed.data.length} qual signal(s) skipped`);
        if (!flagged.has(a.docId)) await repo.flagDocument(a.docId, mismatch);
        flagged.add(a.docId);
        continue;
      }
      if (!checked.has(a.docId) && (await repo.clearMismatch(a.docId))) unflagged++;
      checked.add(a.docId);
      const v = verifyQuotes(parsed.data, pages);
      droppedQual += v.dropped.length;
      for (const d of v.dropped) log(`signals: analysis ${a.analysisId}: qual ${d.signal.type} p.${d.signal.evidence_page} dropped: ${d.reason}`);
      v.kept.forEach((s) =>
        rows.push({
          dedupeKey: qualKey(a, s.type, s.evidence_quote),
          stockId: a.stockId, ruleId: s.type, kind: 'qual', severity: s.severity, score: s.severity,
          payload: { text: `${s.direction}: ${s.summary}`, analysis_id: a.analysisId },
          evidence: { doc_id: a.docId, url: a.url, page: s.evidence_page, quote: s.evidence_quote, ...(s.model_quote && { model_quote: s.model_quote }) }, // D38
        }),
      );
    } catch (err) {
      failures.push(`analysis ${a.analysisId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const nAnalyses = rows.length;

  const rules = quantRules(opts.config);
  const stocks = await repo.listStocks();
  for (const stock of stocks) {
    const metrics = (await repo.listMetrics(stock.id)).filter((m) => RULE_METHODS.has(m.method));
    for (const rule of rules) {
      const q = rule.evaluate(stock, metrics);
      if (!q) continue;
      const link = await repo.resultsLink(stock.id, q.payload.periodEnd);
      rows.push({
        dedupeKey: `${stock.id}:${q.ruleId}:${q.payload.periodEnd}`,
        stockId: stock.id, ruleId: q.ruleId, kind: 'quant', severity: q.severity, score: q.score,
        payload: { ...q.payload, text: q.text },
        evidence: { doc_id: link?.docId ?? null, url: link?.url ?? '', page: null, quote: null },
      });
    }
  }

  const inserted = await repo.insertSignals(rows);

  // D91: before scoring, one row per fact: the others are marked dup_of it (kept in the table, not scored or shown)
  const stored = await repo.listQual();
  const { dupOf } = mergeQualDuplicates(stored);
  const changes = stored.flatMap((r) => (dupOf.get(r.id) === r.dupOfId ? [] : [{ id: r.id, dupOfId: dupOf.get(r.id) ?? null }]));
  await repo.setSignalDupOf(changes);
  const mergedStocks: Record<number, number> = {};
  for (const c of changes) {
    if (c.dupOfId === null) continue;
    const stockId = stored.find((r) => r.id === c.id)!.stockId;
    mergedStocks[stockId] = (mergedStocks[stockId] ?? 0) + 1;
  }
  const merged = Object.values(mergedStocks).reduce((a, b) => a + b, 0);

  const result: JobRunResult = {
    ok: failures.length === 0,
    nIn: rows.length,
    nOut: inserted,
    error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null,
  };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, inserted, qual: nAnalyses, quant: rows.length - nAnalyses, droppedQual, flaggedDocs: flagged.size, unflaggedDocs: unflagged, merged, mergedStocks, rows };
}
