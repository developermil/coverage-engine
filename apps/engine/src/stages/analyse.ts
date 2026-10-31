import { analyseDocument, type AnalysisRepo } from '../analyse/analyse.ts';
import { LlmBudgetError, type LLMClient, type PromptSpec } from '../llm/types.ts';
import type { DocType } from '../sources/types.ts';
import type { JobLog, JobRunResult, StageReport } from './job-log.ts';

export interface AnalyseDoc {
  id: number;
  stockId: number;
  sha256: string;
  docType: DocType;
  stock: { name: string; nseSymbol: string | null };
  sector?: string | null;
  /** D67 (2): for the client layer's one document per stock and quarter. */
  filedAt?: Date;
  pageCount?: number | null;
}

export interface AnalyseStageRepo extends JobLog {
  /** Text-layer documents (extracted or analysed, needs_ocr false) of these types, by id. */
  listToAnalyse(docTypes: DocType[]): Promise<AnalyseDoc[]>;
  textByPage(doc: AnalyseDoc): Promise<string[]>;
  prevMetrics(doc: AnalyseDoc): Promise<Record<string, unknown>>;
  /** D21: every document row with these bytes shares the outcome. */
  markAnalysed(sha256: string): Promise<void>;
  markFailed(sha256: string, error: string): Promise<void>;
}

export interface AnalyseReport extends StageReport {
  /** `<id>@<version>` → documents analysed with a new call, served from cache, failed. */
  byPrompt: Record<string, { new: number; cached: number; failed: number }>;
  llmCalls: number;
  /** D38: invalid prompt files left out of this run, `<file>: <problem>`. */
  skippedPrompts: string[];
  /** F4: documents not analysed because the budget was reached; they stay `extracted` for the next run. */
  backlog: number;
}

/** F4: RESULTS > TRANSCRIPT > ANNUAL_REPORT > everything else; by id within a type. */
const PRIORITY: Partial<Record<DocType, number>> = { RESULTS: 0, TRANSCRIPT: 1, ANNUAL_REPORT: 2 };
export const byPriority = <T extends { id: number; docType: DocType }>(docs: T[]) =>
  [...docs].sort((a, b) => (PRIORITY[a.docType] ?? 3) - (PRIORITY[b.docType] ?? 3) || a.id - b.id);

/**
 * §1 Analyse: every registry prompt on every document whose type it applies to. The analysis key carries prompt@version
 * (D10), so a new prompt file or a version bump costs calls only for the documents it applies to. Documents go in
 * priority order (F4); when the budget is reached (I4) the run stops and reports the rest as backlog, exit ok.
 */
export async function runAnalyse(opts: {
  prompts: PromptSpec[];
  skippedPrompts?: string[];
  llm: LLMClient;
  repo: AnalyseStageRepo;
  analyses: AnalysisRepo;
  log?: (msg: string) => void;
}): Promise<AnalyseReport> {
  const { prompts, skippedPrompts = [], llm, repo, analyses, log = console.error } = opts;
  for (const s of skippedPrompts) log(`WARNING: prompt file skipped: ${s}`);
  const jobRunId = await repo.startJob('analyse');
  const docs = byPriority(await repo.listToAnalyse([...new Set(prompts.flatMap((p) => p.appliesTo))]));
  const byPrompt: AnalyseReport['byPrompt'] = Object.fromEntries(prompts.map((p) => [`${p.id}@${p.version}`, { new: 0, cached: 0, failed: 0 }]));
  const failures: string[] = [];
  const done = new Set<string>(); // D21: rows sharing bytes share the outcome
  let llmCalls = 0;
  let nOut = 0;
  let backlog = 0;
  try {
    for (const [i, doc] of docs.entries()) {
      const errors: string[] = [];
      try {
        for (const prompt of prompts.filter((p) => p.appliesTo.includes(doc.docType))) {
          const counts = byPrompt[`${prompt.id}@${prompt.version}`]!;
          const r = await analyseDocument({ llm, prompt, repo: analyses, doc, stock: doc.stock, textByPage: await repo.textByPage(doc), prevMetrics: await repo.prevMetrics(doc), log });
          llmCalls += r.calls;
          if (r.kind === 'failed') {
            counts.failed++;
            errors.push(`${prompt.id}@${prompt.version}: ${r.error}`);
          } else counts[r.kind]++;
        }
      } catch (err) {
        if (!(err instanceof LlmBudgetError)) throw err;
        // F4: the rest waits for the next run (still `extracted`), highest priority first; the footer shows the count.
        backlog = docs.slice(i).filter((d) => !done.has(d.sha256)).length;
        log(`budget: ${err.message}; ${backlog} document(s) deferred to the next run`);
        break;
      }
      done.add(doc.sha256);
      if (errors.length) {
        await repo.markFailed(doc.sha256, errors.join('; '));
        failures.push(`#${doc.id}: ${errors.join('; ')}`);
      } else {
        await repo.markAnalysed(doc.sha256);
        nOut++;
      }
    }
  } catch (err) {
    // Billing/auth (LlmFatalError) or a bug: close the job_run, then the CLI prints one STOPPED line. No retry.
    await repo.finishJob(jobRunId, { ok: false, nIn: docs.length, nOut, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
  const result: JobRunResult = { ok: failures.length === 0, nIn: docs.length, nOut, error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, byPrompt, llmCalls, skippedPrompts, backlog };
}
