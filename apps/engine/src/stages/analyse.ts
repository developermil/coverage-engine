import { analyseDocument, type AnalysisRepo } from '../analyse/analyse.ts';
import type { LLMClient, PromptSpec } from '../llm/types.ts';
import type { DocType } from '../sources/types.ts';
import type { JobLog, JobRunResult, StageReport } from './job-log.ts';

export interface AnalyseDoc {
  id: number;
  sha256: string;
  docType: DocType;
  stock: { name: string; nseSymbol: string | null };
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
}

/**
 * §1 Analyse: every registry prompt on every document whose type it applies to. The analysis key carries prompt@version
 * (D10), so a new prompt file or a version bump costs calls only for the documents it applies to.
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
  const docs = await repo.listToAnalyse([...new Set(prompts.flatMap((p) => p.appliesTo))]);
  const byPrompt: AnalyseReport['byPrompt'] = Object.fromEntries(prompts.map((p) => [`${p.id}@${p.version}`, { new: 0, cached: 0, failed: 0 }]));
  const failures: string[] = [];
  let llmCalls = 0;
  let nOut = 0;
  for (const doc of docs) {
    const errors: string[] = [];
    for (const prompt of prompts.filter((p) => p.appliesTo.includes(doc.docType))) {
      const counts = byPrompt[`${prompt.id}@${prompt.version}`]!;
      const r = await analyseDocument({ llm, prompt, repo: analyses, doc, stock: doc.stock, textByPage: await repo.textByPage(doc), prevMetrics: await repo.prevMetrics(doc), log });
      llmCalls += r.calls;
      if (r.kind === 'failed') {
        counts.failed++;
        errors.push(`${prompt.id}@${prompt.version}: ${r.error}`);
      } else counts[r.kind]++;
    }
    if (errors.length) {
      await repo.markFailed(doc.sha256, errors.join('; '));
      failures.push(`#${doc.id}: ${errors.join('; ')}`);
    } else {
      await repo.markAnalysed(doc.sha256);
      nOut++;
    }
  }
  const result: JobRunResult = { ok: failures.length === 0, nIn: docs.length, nOut, error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null };
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, byPrompt, llmCalls, skippedPrompts };
}
