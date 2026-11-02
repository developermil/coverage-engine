import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { analyseDocument, analysisSchema, docText, type AnalysisRepo } from '../analyse/analyse.ts';
import type { LlmSettings } from '../config/settings.ts';
import { worstCaseInr } from '../llm/spend.ts';
import { LlmBudgetError, type LLMClient, type PromptSpec } from '../llm/types.ts';
import { numbersOnlyQuote, QUAL_TYPES, type QualSignal, routineReason, softLabel, verifyQuotes } from '../signals/qual.ts';

/** B-25: the doc types the eval set covers (results, concall transcripts, investor decks). */
export const EVAL_DOC_TYPES = ['RESULTS', 'TRANSCRIPT', 'INVESTOR_PPT'] as const;
export type EvalDocType = (typeof EVAL_DOC_TYPES)[number];
const POLARITY = z.enum(['positive', 'negative', 'neutral']);
/** D77: a predicted signal matches an expected one when type and polarity are equal and the page is within ±1. */
const PAGE_TOLERANCE = 1;
/** D77: a labelled metric equals the stored XBRL value within 0.5 %. */
const METRIC_TOLERANCE = 0.005;
const MAX_METRICS = 5;

const ExpectedSignal = z.object({ type: z.enum(QUAL_TYPES), polarity: POLARITY, page: z.number().int().min(1), quote: z.string().min(1) });
const ProposedSignal = ExpectedSignal.extend({ severity: z.number().int(), summary: z.string(), quote_found: z.boolean() });
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** One file per filing in eval/filings/ (spec §8 Eval set). `proposed` is the model's draft; only `expected_*` are scored. */
export const EvalLabelSchema = z.object({
  stock: z.string().min(1),
  doc_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  doc_type: z.enum(EVAL_DOC_TYPES),
  quarter: z.string().regex(/^\d{4}-(03-31|06-30|09-30|12-31)$/, 'a quarter end'),
  document_id: z.number().int().optional(),
  url: z.string().optional(),
  expected_signals: z.array(ExpectedSignal),
  expected_metrics: z.record(z.string(), z.number()).refine((m) => Object.keys(m).length <= MAX_METRICS, `at most ${MAX_METRICS} metrics`),
  proposed: z.array(ProposedSignal).nullable().optional(),
  labelled_by: z.string().min(1).nullable(),
  labelled_at: isoDay.nullable(),
});
export type EvalLabel = z.infer<typeof EvalLabelSchema>;

/** Every *.yaml in `dir`; an invalid file is reported, not scored. */
export function loadEvalLabels(dir: string): { labels: { file: string; label: EvalLabel }[]; errors: string[] } {
  const labels: { file: string; label: EvalLabel }[] = [];
  const errors: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort()) {
    const r = EvalLabelSchema.safeParse(parse(readFileSync(join(dir, file), 'utf8')));
    if (r.success) labels.push({ file, label: r.data });
    else errors.push(`${file}: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return { labels, errors };
}

/** D77: greedy one-to-one; each expected signal takes the first unused prediction of the same type and polarity within ±1 page. */
export function matchSignals(expected: EvalLabel['expected_signals'], predicted: QualSignal[]): number {
  return matchedExpected(expected, predicted).filter(Boolean).length;
}

/** The D77 greedy match, per expected signal: true when it took a prediction. */
function matchedExpected(expected: EvalLabel['expected_signals'], predicted: QualSignal[], used = new Set<number>()): boolean[] {
  return expected.map((e) => {
    const i = predicted.findIndex((p, k) => !used.has(k) && p.type === e.type && p.direction === e.polarity && Math.abs(p.evidence_page - e.page) <= PAGE_TOLERANCE);
    if (i >= 0) used.add(i);
    return i >= 0;
  });
}

export interface EvalDoc {
  id: number;
  docType: EvalDocType | string;
  stock: { name: string; nseSymbol: string | null };
  sector?: string | null;
  textByPage: string[];
  prevMetrics: Record<string, unknown>;
}

export interface EvalRepo {
  /** The stored, extracted document with these bytes (any copy), or null. */
  doc(sha256: string): Promise<EvalDoc | null>;
  /** The stored XBRL value of this stock's metric for the quarter, or null. */
  metric(symbol: string, periodEnd: string, name: string): Promise<number | null>;
}

export interface EvalReport {
  labels: number;
  unlabelled: number;
  missing: string[];
  scored: number;
  expected: number;
  predicted: number;
  matched: number;
  evidenceOk: number;
  recall: number;
  precision: number;
  evidenceMatch: number;
  /** D101 R1: predictions dropped as a table row / bare numbers before scoring, as the signals stage drops them. */
  tableRows: number;
  metricsExpected: number;
  metricsOk: number;
  /** LLM calls sent this run, analyses served from cache, analyses a real run would still send (dry run). */
  calls: number;
  cached: number;
  toCall: number;
  failed: string[];
  /** Budget reached (D39): these filings were not run and are not scored. */
  deferred: string[];
  newInr: number;
  worstCaseInr: number;
  perFiling: { stock: string; docType: string; expected: number; predicted: number; matched: number; evidenceOk: number }[];
  /** The same counts per signal type over the scored filings (a matched pair has one type on both sides). */
  perType: Record<string, TypeCounts>;
  /** D118: predictions each label rule removed, split by whether the D77 match (before the rules) paired them with a labelled signal. */
  ruleHits: Record<string, { true: number; false: number }>;
  /** D121: predictions (after the rules) that the signals stage would soft-label and cap at 2, per type; they still count as predicted. */
  softCapped: Record<string, number>;
}

interface TypeCounts { expected: number; predicted: number; matched: number; evidenceOk: number }

const ratio = (a: number, b: number) => (b === 0 ? 0 : a / b);
const label12 = (l: EvalLabel) => `${l.stock} ${l.doc_sha256.slice(0, 12)} (${l.doc_type})`;

/**
 * B-25 `ce eval --model X`: the core prompts of each labelled filing's doc type, from the analysis cache when
 * (sha, prompt@version, model) is stored, else one call under the D39 budget (the client stops a call over the cap).
 * Micro-averaged over the scored filings: recall = matched / expected, precision = matched / predicted, evidence match =
 * predicted signals whose quote is found in the extracted text (the B-12 matcher), metrics within 0.5 % of stored XBRL.
 * ₹ is new spend only. A document that is not stored is listed, never scored as 0 recall.
 */
export async function runEval(o: {
  labels: EvalLabel[];
  repo: EvalRepo;
  llm: LLMClient;
  prompts: PromptSpec[];
  analyses: AnalysisRepo;
  settings: LlmSettings;
  dryRun?: boolean;
  /** D118: rule codes (R-Q …) to turn off, to measure each rule. */
  skipRules?: ReadonlySet<string>;
  log?: (msg: string) => void;
}): Promise<EvalReport> {
  const { repo, llm, analyses, log = console.error } = o;
  const r: EvalReport = {
    labels: o.labels.length, unlabelled: 0, missing: [], scored: 0, expected: 0, predicted: 0, matched: 0, evidenceOk: 0, recall: 0, precision: 0, evidenceMatch: 0, tableRows: 0,
    metricsExpected: 0, metricsOk: 0, calls: 0, cached: 0, toCall: 0, failed: [], deferred: [], newInr: 0, worstCaseInr: 0, perFiling: [], perType: {}, ruleHits: {}, softCapped: {},
  };
  const bump = (type: string, k: keyof TypeCounts) => {
    const t = (r.perType[type] ??= { expected: 0, predicted: 0, matched: 0, evidenceOk: 0 });
    t[k]++;
  };
  let budgetHit = false;
  for (const label of o.labels) {
    if (!label.labelled_by) {
      r.unlabelled++;
      continue;
    }
    const doc = await repo.doc(label.doc_sha256);
    if (!doc) {
      r.missing.push(`${label12(label)}: document not stored`);
      continue;
    }
    const prompts = o.prompts.filter((p) => p.appliesTo.includes(label.doc_type));
    let predicted: QualSignal[] = [];
    let complete = prompts.length > 0;
    for (const prompt of prompts) {
      const model = llm.modelFor(prompt.modelTier);
      const hit = await analyses.find({ docSha256: label.doc_sha256, promptId: prompt.id, promptVersion: prompt.version, model, scope: 'core' });
      const parsed = hit ? analysisSchema(prompt).safeParse(hit.output) : null;
      if (parsed?.success) {
        r.cached++;
        predicted.push(...(parsed.data.qual_signals ?? []));
        continue;
      }
      if (o.dryRun || budgetHit) {
        r.toCall++;
        const bytes = Buffer.byteLength(docText(doc.textByPage.slice(0, prompt.maxInputPages)));
        r.worstCaseInr += worstCaseInr(o.settings, model, bytes, prompt.maxOutputTokens ?? o.settings.max_output_tokens);
        complete = false;
        continue;
      }
      try {
        const out = await analyseDocument({ llm, prompt, repo: analyses, doc: { id: doc.id, sha256: label.doc_sha256 }, stock: doc.stock, textByPage: doc.textByPage, prevMetrics: doc.prevMetrics, log });
        r.calls += out.calls;
        if (out.kind === 'failed') {
          r.failed.push(`${label12(label)} ${prompt.id}@${prompt.version}: ${out.error}`);
          complete = false;
          continue;
        }
        if (out.kind === 'new') r.newInr += out.costInr;
        else r.cached++;
        predicted.push(...(out.output.qual_signals ?? []));
      } catch (err) {
        if (!(err instanceof LlmBudgetError)) throw err; // billing/auth: STOPPED, no retry (CLAUDE.md)
        log(`eval: budget: ${err.message}; the rest is not run`);
        budgetHit = true;
        r.toCall++;
        complete = false;
      }
    }
    if (!complete) {
      if (budgetHit) r.deferred.push(label12(label));
      continue;
    }
    const raw = predicted.length;
    predicted = predicted.filter((p) => !numbersOnlyQuote(p.evidence_quote)); // D101 R1: the digest never sees these
    r.tableRows += raw - predicted.length;
    const truth = new Set<number>();
    matchedExpected(label.expected_signals, predicted, truth);
    predicted = predicted.filter((p, i) => {
      const why = routineReason(p, doc.sector, { skip: o.skipRules }); // D102 R3 + S43 + D118, as the signals stage drops them
      const code = why?.match(/^R-[A-Z]/)?.[0];
      if (code) (r.ruleHits[code] ??= { true: 0, false: 0 })[truth.has(i) ? 'true' : 'false']++;
      return !why;
    });
    const hits = matchedExpected(label.expected_signals, predicted);
    const kept = verifyQuotes(predicted, doc.textByPage).kept;
    const matched = hits.filter(Boolean).length;
    const evidenceOk = kept.length;
    label.expected_signals.forEach((e, i) => {
      bump(e.type, 'expected');
      if (hits[i]) bump(e.type, 'matched');
    });
    for (const p of predicted) bump(p.type, 'predicted');
    for (const p of predicted) if (softLabel(p.type, p.evidence_quote)) r.softCapped[p.type] = (r.softCapped[p.type] ?? 0) + 1;
    for (const p of kept) bump(p.type, 'evidenceOk');
    r.scored++;
    r.expected += label.expected_signals.length;
    r.predicted += predicted.length;
    r.matched += matched;
    r.evidenceOk += evidenceOk;
    r.perFiling.push({ stock: label.stock, docType: label.doc_type, expected: label.expected_signals.length, predicted: predicted.length, matched, evidenceOk });
    for (const [name, want] of Object.entries(label.expected_metrics)) {
      r.metricsExpected++;
      const got = await repo.metric(label.stock, label.quarter, name);
      if (got !== null && Math.abs(got - want) <= METRIC_TOLERANCE * Math.abs(want)) r.metricsOk++;
    }
  }
  r.recall = ratio(r.matched, r.expected);
  r.precision = ratio(r.matched, r.predicted);
  r.evidenceMatch = ratio(r.evidenceOk, r.predicted);
  return r;
}

/** The last quarter end strictly before the filing (results are filed after the quarter they report). */
export function quarterOf(filedAt: Date): string {
  const ist = new Date(filedAt.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const q = Math.floor(ist.getUTCMonth() / 3); // 0 = Jan–Mar
  return q === 0 ? `${y - 1}-12-31` : `${y}-${['03-31', '06-30', '09-30'][q - 1]}`;
}

/**
 * `ce eval draft`: n filings spread over doc types (results, transcript, deck in turn) and, within a type, over stocks
 * (the stock picked least so far, then the oldest id).
 */
export function pickFilings<T extends { id: number; stock: string; docType: string }>(docs: T[], n: number): T[] {
  const byType = EVAL_DOC_TYPES.map((t) => docs.filter((d) => d.docType === t).sort((a, b) => a.id - b.id));
  const perStock = new Map<string, number>();
  const picked: T[] = [];
  while (picked.length < n && byType.some((l) => l.length)) {
    for (const list of byType) {
      if (picked.length >= n || !list.length) continue;
      const best = list.reduce((b, d) => ((perStock.get(d.stock) ?? 0) < (perStock.get(b.stock) ?? 0) ? d : b));
      list.splice(list.indexOf(best), 1);
      perStock.set(best.stock, (perStock.get(best.stock) ?? 0) + 1);
      picked.push(best);
    }
  }
  return picked;
}

/** A draft label: the model's current signals as `proposed` (quote checked against the text), nothing expected yet. */
export function draftLabel(d: {
  stock: string;
  sha256: string;
  docType: EvalDocType;
  documentId: number;
  url: string;
  filedAt: Date;
  proposed: QualSignal[] | null;
  textByPage: string[];
  metrics: Record<string, number>;
}): EvalLabel {
  const found = d.proposed ? new Set(verifyQuotes(d.proposed, d.textByPage).kept.map((k) => k.model_quote ?? k.evidence_quote)) : new Set<string>();
  return {
    stock: d.stock, doc_sha256: d.sha256, doc_type: d.docType, quarter: quarterOf(d.filedAt), document_id: d.documentId, url: d.url,
    expected_signals: [],
    expected_metrics: Object.fromEntries(Object.entries(d.metrics).slice(0, MAX_METRICS)),
    proposed: d.proposed?.map((s) => ({ type: s.type, polarity: s.direction, page: s.evidence_page, quote: s.evidence_quote, severity: s.severity, summary: s.summary, quote_found: found.has(s.evidence_quote) })) ?? null,
    labelled_by: null, labelled_at: null,
  };
}

/**
 * Re-running `ce eval draft` over an existing file: a labelled file (non-empty expected_signals, or labelled_by set) is
 * kept as it is; otherwise the new draft is written, keeping the old `proposed` when the new one is null or empty.
 */
export function mergeDraft(existing: EvalLabel | undefined, fresh: EvalLabel): EvalLabel | 'keep' {
  if (!existing) return fresh;
  if (existing.labelled_by || existing.expected_signals.length) return 'keep';
  return fresh.proposed?.length || !existing.proposed?.length ? fresh : { ...fresh, proposed: existing.proposed };
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/** `.review/eval-labels.md`: one row per proposed signal (or one per filing with none) for ✓ / ✗ / fix marks. */
export function labelSheet(rows: { file: string; label: EvalLabel }[]): string {
  const out = [
    '# Eval labels v0 (B-25): mark each row ✓ (keep), ✗ (delete) or fix (write the right type / polarity / page / quote)',
    '',
    'Add a row for any signal the model missed. Metrics are pre-filled from stored XBRL in each YAML file.',
    '',
    '| filing | page | proposed signal | quote | quote found | ✓/✗/fix |',
    '|---|---|---|---|---|---|',
  ];
  for (const { label: l } of rows) {
    const name = `${l.stock} ${l.doc_type} ${l.quarter}`;
    const url = l.url ?? '';
    if (!l.proposed?.length) {
      out.push(`| ${name} | [doc](${url}) | ${l.proposed ? '(no signal proposed)' : '(not analysed yet)'} | | | |`);
      continue;
    }
    for (const p of l.proposed) out.push(`| ${name} | [p. ${p.page}](${url}#page=${p.page}) | ${p.type} ${p.polarity} | ${cell(p.quote)} | ${p.quote_found ? 'yes' : 'no'} | |`);
  }
  out.push('', `Files: ${rows.map((r) => r.file).join(', ')}`, '');
  return out.join('\n');
}
