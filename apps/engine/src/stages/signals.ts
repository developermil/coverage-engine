import { createHash } from 'node:crypto';
import type { MetricRow } from '../metrics/repo.ts';
import { PatSurpriseRule, type SignalsConfig } from '../signals/pat-surprise.ts';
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
  /** pat_owners rows of one stock, any method; the stage keeps only xbrl/computed (D5). */
  listMetrics(stockId: number): Promise<MetricRow[]>;
  /** The RESULTS filing that reported the quarter ending `periodEnd`, for the card link. */
  resultsLink(stockId: number, periodEnd: string): Promise<{ docId: number; url: string } | null>;
  /** Inserts, skipping rows whose dedupeKey exists; returns the number inserted. */
  insertSignals(rows: NewSignal[]): Promise<number>;
}

export interface SignalsReport extends StageReport {
  inserted: number;
  qual: number;
  quant: number;
  droppedQual: number;
  rows: NewSignal[];
}

/** D44: keyed on the document's bytes and the quote, not the analysis, so a prompt version bump citing the same passage adds nothing. */
const qualKey = (a: SignalAnalysis, type: string, quote: string) =>
  `${a.stockId}:qual:${a.docSha256}:${type}:${createHash('sha1').update(normaliseForMatch(quote)).digest('hex')}`;

/** D5: numbers that trigger quant signals come only from XBRL or values computed from it, never from the LLM. */
const RULE_METHODS: ReadonlySet<MetricRow['method']> = new Set(['xbrl', 'computed']);

/**
 * spec §5 Signals (B-16c, lifted out of demo.ts). Qual: each analysis's `qual_signals`, checked against the core schema,
 * kept only if the D37/D38 matcher finds the quote on its page (the stored quote is filing text). Quant: pat_surprise on
 * XBRL/computed metrics only. Analysis output is never read for numbers. nOut = rows inserted this run.
 */
export async function runSignals(opts: { repo: SignalsRepo; config: SignalsConfig; log?: (msg: string) => void }): Promise<SignalsReport> {
  const { repo, log = console.error } = opts;
  const jobRunId = await repo.startJob('signals');
  const rows: NewSignal[] = [];
  let droppedQual = 0;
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
      const v = verifyQuotes(parsed.data, await repo.textByPage(a));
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

  const rule = new PatSurpriseRule(opts.config.pat_surprise);
  const stocks = await repo.listStocks();
  for (const stock of stocks) {
    const metrics = (await repo.listMetrics(stock.id)).filter((m) => RULE_METHODS.has(m.method));
    const pat = rule.evaluate(stock, metrics);
    if (!pat) continue;
    const p = pat.payload;
    const link = await repo.resultsLink(stock.id, p.periodEnd);
    rows.push({
      dedupeKey: `${stock.id}:${pat.ruleId}:${p.periodEnd}`,
      stockId: stock.id, ruleId: pat.ruleId, kind: 'quant', severity: pat.severity, score: pat.score,
      payload: { ...p, text: `PAT (owners) ${(p.growth * 100).toFixed(1)} % YoY: ₹${(p.current / 1e7).toFixed(0)} cr in the quarter to ${p.periodEnd} vs ₹${(p.previous / 1e7).toFixed(0)} cr to ${p.prevPeriodEnd} (XBRL)` },
      evidence: { doc_id: link?.docId ?? null, url: link?.url ?? '', page: null, quote: null },
    });
  }

  const inserted = await repo.insertSignals(rows);
  const result: JobRunResult = {
    ok: failures.length === 0,
    nIn: rows.length,
    nOut: inserted,
    error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null,
  };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, inserted, qual: nAnalyses, quant: rows.length - nAnalyses, droppedQual, rows };
}
