import { createHash } from 'node:crypto';
import type { MetricRow } from '../metrics/repo.ts';
import type { SignalsConfig } from '../signals/pat-surprise.ts';
import { quantRules } from '../signals/rules/index.ts';
import { stockMismatch, type StockIdentity } from '../signals/doc-identity.ts';
import { mergeQualDuplicates, type QualRow } from '../signals/merge.ts';
import { CoreSignalsSchema, normaliseForKey, routineReason, verifyQuotes } from '../signals/qual.ts';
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
  /** stock.sector, for the S43 BFSI capex_cycle rule. */
  sector?: string | null;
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
  /** D101: a new qual row of a document already seen keeps the document's first detection, so a re-analysis does not restart its 7-day window. */
  detectedAt?: Date;
}

/** D101: a stored qual row by its key, for retiring the rows the latest analysis of its document no longer yields. */
export interface StoredQualKey {
  dedupeKey: string;
  detectedAt: Date;
  retired: boolean;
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
  /** D101: every stored qual row that has a dedupe key (retired or not). */
  listQualKeys(): Promise<StoredQualKey[]>;
  /** D101: sets retired_at on the rows with these keys (null brings them back). */
  setRetired(keys: string[], at: Date | null): Promise<void>;
  /** D91: every stored qual signal not retired (D101) with its filing (doc type, filed at) and its current dup_of_id. */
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
  /** D101: stored qual rows retired this run (the latest analysis of their document no longer yields them) and brought back. */
  retired: number;
  unretired: number;
  /** D118: of the rows retired this run, how many each label rule (R-Q … R-N) stopped yielding. */
  retiredRules: Record<string, number>;
  /** D91: qual rows newly marked dup_of another (same fact) this run, in total and per stock id. */
  merged: number;
  mergedStocks: Record<number, number>;
  rows: NewSignal[];
}

/** D44: keyed on the document's bytes and the quote, not the analysis, so a prompt version bump citing the same passage adds nothing. */
const docKey = (a: Pick<SignalAnalysis, 'stockId' | 'docSha256'>) => `${a.stockId}:qual:${a.docSha256}:`;
const qualKey = (a: SignalAnalysis, type: string, quote: string) => `${docKey(a)}${type}:${createHash('sha1').update(normaliseForKey(quote)).digest('hex')}`;
/** The document part of a qual dedupe key (stock:qual:sha:). */
const docKeyOf = (dedupeKey: string) => dedupeKey.split(':').slice(0, 3).join(':') + ':';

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
  // D101: documents whose latest analyses were all read this run; their stored qual rows these analyses no longer yield are retired
  const read = new Set<string>();
  const unread = new Set<string>();
  // D118: the stored key a routine-dropped signal would have, with its reason, for the retire log
  const routineByKey = new Map<string, string>();

  for (const a of await repo.listAnalyses()) {
    const raw = (a.output as { qual_signals?: unknown } | null)?.qual_signals ?? [];
    const parsed = CoreSignalsSchema.safeParse(raw);
    if (!parsed.success) {
      log(`signals: analysis ${a.analysisId}: qual_signals invalid, skipped`);
      unread.add(docKey(a));
      continue;
    }
    if (!parsed.data.length) {
      read.add(docKey(a));
      continue;
    }
    try {
      const pages = await repo.textByPage(a);
      const mismatch = a.stock ? stockMismatch(pages[0] ?? '', a.stock) : null;
      if (mismatch) {
        log(`signals: doc ${a.docId}: ${mismatch}; ${parsed.data.length} qual signal(s) skipped`);
        if (!flagged.has(a.docId)) await repo.flagDocument(a.docId, mismatch);
        flagged.add(a.docId);
        unread.add(docKey(a));
        continue;
      }
      if (!checked.has(a.docId) && (await repo.clearMismatch(a.docId))) unflagged++;
      checked.add(a.docId);
      const routine = parsed.data.flatMap((signal) => { const reason = routineReason(signal, a.sector); return reason ? [{ signal, reason }] : []; }); // D102 R3
      for (const s of verifyQuotes(routine.map((d) => ({ ...d.signal, why: d.reason })), pages, { prose: true }).kept) routineByKey.set(qualKey(a, s.type, s.evidence_quote), s.why);
      const v = verifyQuotes(parsed.data.filter((s) => !routineReason(s, a.sector)), pages, { prose: true });
      droppedQual += routine.length + v.dropped.length;
      for (const d of [...routine, ...v.dropped]) log(`signals: analysis ${a.analysisId}: qual ${d.signal.type} p.${d.signal.evidence_page} dropped: ${d.reason}`);
      v.kept.forEach((s) =>
        rows.push({
          dedupeKey: qualKey(a, s.type, s.evidence_quote),
          stockId: a.stockId, ruleId: s.type, kind: 'qual', severity: s.severity, score: s.severity,
          payload: { text: `${s.direction}: ${s.summary}`, analysis_id: a.analysisId },
          evidence: { doc_id: a.docId, url: a.url, page: s.evidence_page, quote: s.evidence_quote, ...(s.model_quote && { model_quote: s.model_quote }) }, // D38
        }),
      );
      read.add(docKey(a));
    } catch (err) {
      failures.push(`analysis ${a.analysisId}: ${err instanceof Error ? err.message : String(err)}`);
      unread.add(docKey(a));
    }
  }
  const nAnalyses = rows.length;

  // D101: a new row of a document seen before keeps the document's first detection (its 7-day window does not restart)
  const storedKeys = await repo.listQualKeys();
  const firstSeen = new Map<string, Date>();
  for (const k of storedKeys) {
    const d = docKeyOf(k.dedupeKey);
    if (!firstSeen.has(d) || k.detectedAt < firstSeen.get(d)!) firstSeen.set(d, k.detectedAt);
  }
  const storedSet = new Set(storedKeys.map((k) => k.dedupeKey));
  for (const r of rows) {
    const first = firstSeen.get(docKeyOf(r.dedupeKey));
    if (first && !storedSet.has(r.dedupeKey)) r.detectedAt = first;
  }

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

  // D101: retire what the latest analyses of a fully read document no longer yield (a prompt version, R1); bring back what they yield again
  const yielded = new Set(rows.slice(0, nAnalyses).map((r) => r.dedupeKey));
  const settled = (k: StoredQualKey) => read.has(docKeyOf(k.dedupeKey)) && !unread.has(docKeyOf(k.dedupeKey));
  const toRetire = storedKeys.filter((k) => settled(k) && !k.retired && !yielded.has(k.dedupeKey)).map((k) => k.dedupeKey);
  const toRestore = storedKeys.filter((k) => k.retired && yielded.has(k.dedupeKey)).map((k) => k.dedupeKey);
  await repo.setRetired(toRetire, new Date());
  await repo.setRetired(toRestore, null);
  const retiredRules: Record<string, number> = {};
  for (const k of toRetire) {
    const why = routineByKey.get(k);
    const code = why?.match(/^(R-[A-Z])/)?.[1];
    if (code) retiredRules[code] = (retiredRules[code] ?? 0) + 1;
    log(`signals: qual ${k} retired: ${why ?? 'the latest analysis of its document no longer yields it'}`);
  }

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
  return { jobRunId, ...result, inserted, qual: nAnalyses, quant: rows.length - nAnalyses, droppedQual, retired: toRetire.length, unretired: toRestore.length, retiredRules, flaggedDocs: flagged.size, unflaggedDocs: unflagged, merged, mergedStocks, rows };
}
