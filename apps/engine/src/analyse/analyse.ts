import { z } from 'zod';
import { outputZod } from '../llm/prompt.ts';
import { LlmSchemaError, type LLMClient, type PromptSpec } from '../llm/types.ts';
import { CoreSignalsSchema } from '../signals/qual.ts';

/** Any prompt's output: the prompt's own schema runs first, then the fixed core check on qual_signals (spec §4). */
const CoreOutput = z.looseObject({ qual_signals: CoreSignalsSchema.optional() });
export type AnalysisOutput = z.infer<typeof CoreOutput>;
export type ResultsSummary = AnalysisOutput & { headline: string; drivers?: string[]; guidance?: string; red_flags?: string[] };

export const analysisSchema = (prompt: PromptSpec) => outputZod(prompt).pipe(CoreOutput) as z.ZodType<AnalysisOutput>;

/** D10/D16/D21: one analysis per (doc_sha256, prompt, version, model, scope). */
export interface AnalysisKey {
  docSha256: string;
  promptId: string;
  promptVersion: number;
  model: string;
  scope: string;
}

export interface AnalysisRow extends AnalysisKey {
  documentId: number;
  layer?: 'core' | 'client'; // B-27: client rows have scope = tenant id; default core
  output: unknown;
  tokensIn: number;
  tokensOut: number;
  costInr: number;
}

export interface AnalysisRepo {
  find(key: AnalysisKey): Promise<{ output: unknown } | null>;
  save(row: AnalysisRow): Promise<void>;
}

export class MemoryAnalysisRepo implements AnalysisRepo {
  readonly rows: AnalysisRow[] = [];

  async find(key: AnalysisKey) {
    return this.rows.find((r) => r.docSha256 === key.docSha256 && r.promptId === key.promptId && r.promptVersion === key.promptVersion && r.model === key.model && r.scope === key.scope) ?? null;
  }

  async save(row: AnalysisRow) {
    this.rows.push(row);
  }
}

export type AnalyseOutcome =
  | { kind: 'cached'; output: AnalysisOutput; calls: 0 }
  | { kind: 'new'; output: AnalysisOutput; calls: number; costInr: number; model: string; tokensIn: number; tokensOut: number }
  | { kind: 'failed'; error: string; calls: number };

/** Pages as the model sees them; evidence_page refers to these markers (1-based, as extracted). */
export const docText = (pages: string[]) => pages.map((t, i) => `[page ${i + 1}]\n${t.trim()}`).join('\n\n');

/** What a core prompt receives: the stock, the previous metrics and the first max_input_pages pages (direct and batch path). */
export const coreInputs = (prompt: PromptSpec, stock: { name: string; nseSymbol: string | null }, textByPage: string[], prevMetrics: Record<string, unknown>) => ({
  stock: { name: stock.name, nse_symbol: stock.nseSymbol ?? '' },
  metrics: { prev: prevMetrics },
  doc: { text: docText(textByPage.slice(0, prompt.maxInputPages)) },
});

/**
 * §1 Analyse: one document with one prompt. Cached by (doc_sha256, prompt@version, model, scope) (D10/D21), so the
 * duplicate filing and every re-run cost 0 calls, and a version bump re-runs only that prompt.
 * Schema failures come back as `failed`; budget and billing errors propagate and stop the run.
 */
export async function analyseDocument(opts: {
  llm: LLMClient;
  prompt: PromptSpec;
  repo: AnalysisRepo;
  doc: { id: number; sha256: string };
  stock: { name: string; nseSymbol: string | null };
  textByPage: string[];
  prevMetrics: Record<string, unknown>;
  log?: (msg: string) => void;
}): Promise<AnalyseOutcome> {
  const { llm, prompt, repo, doc, log = console.error } = opts;
  const schema = analysisSchema(prompt);
  const key: AnalysisKey = { docSha256: doc.sha256, promptId: prompt.id, promptVersion: prompt.version, model: llm.modelFor(prompt.modelTier), scope: 'core' };
  const hit = await repo.find(key);
  if (hit) {
    const parsed = schema.safeParse(hit.output);
    if (parsed.success) return { kind: 'cached', output: parsed.data, calls: 0 };
    log(`analyse: cached output for ${doc.sha256.slice(0, 12)} no longer validates; re-running`);
  }
  if (opts.textByPage.length > prompt.maxInputPages) log(`analyse: doc ${doc.id}: only the first ${prompt.maxInputPages} of ${opts.textByPage.length} pages sent (max_input_pages)`);
  const inputs = coreInputs(prompt, opts.stock, opts.textByPage, opts.prevMetrics);
  try {
    const r = await llm.completeJson(prompt, inputs, schema);
    // A refusal re-run server-side (fallbacks) is answered by another model: the row and its key carry that model.
    if (r.model !== key.model) log(`analyse: doc ${doc.id}: ${key.model} requested, ${r.model} answered; stored under ${r.model}`);
    await repo.save({ ...key, model: r.model, documentId: doc.id, output: r.data, tokensIn: r.inputTokens, tokensOut: r.outputTokens, costInr: r.costInr });
    return { kind: 'new', output: r.data, calls: r.calls, costInr: r.costInr, model: r.model, tokensIn: r.inputTokens, tokensOut: r.outputTokens };
  } catch (err) {
    if (err instanceof LlmSchemaError) return { kind: 'failed', error: err.message, calls: 2 };
    throw err;
  }
}
