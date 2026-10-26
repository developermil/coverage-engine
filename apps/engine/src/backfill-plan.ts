import type { LlmSettings } from './config/settings.ts';
import { worstCaseInr } from './llm/spend.ts';
import type { PromptSpec } from './llm/types.ts';

/** D39 (3): what a billing/credit/auth error does to `ce run analyse --backfill` (printed by the dry run). */
export const BILLING_STOP =
  'billing/credit/auth error from the API: the stage prints one STOPPED: line, closes its job_run as failed and exits 1, no retry; ' +
  'analyses already stored stay cached, the rest stays extracted';
/** A budget stop is not an error (D39 (3)). */
export const BUDGET_STOP = 'budget reached: no call over the cap is sent; the stage stops, the rest stays extracted as backlog, exit 0';

/** Signals sent to scenario_writer: ≤ 10 per stock (D71 (3)), each a few hundred bytes of JSON. */
const SCENARIO_SIGNAL_BYTES = 10 * 600;
/** A client prompt also gets the core prompt's output as input (B-27); English JSON ≈ 4 bytes a token. */
const CORE_OUTPUT_BYTES_PER_TOKEN = 4;

export interface PlanRow {
  stage: 'analyse' | 'client' | 'scenarios';
  item: string;
  calls: number;
  cached: number;
  worstInr: number;
  perCallInr: number;
}

/**
 * Dry run of the LLM part of a backfill (0 calls): per prompt, the calls a real run would send and their D39 worst case.
 * Projection: one document per applies_to type per stock-quarter, or the stored count of that type when larger; one
 * client document per tenant stock and quarter (D66); one scenario per stock. A call's input is max_input_pages ×
 * bytesPerPage, at most maxDocBytes, plus the prompt text (D39 reserves 1 token per 2 bytes); the output is the prompt's max_output_tokens (D40).
 * Analyses already stored at the prompt's version are subtracted (D10/D16 cache).
 */
export function planBackfillLlm(o: {
  stocks: number;
  quarters: number;
  settings: LlmSettings;
  bytesPerPage: number;
  /** The largest extracted document seen (bytes); a call's projected input never exceeds it. */
  maxDocBytes: number;
  core: PromptSpec[];
  clients: { tenant: string; stocks: number; prompt: PromptSpec; corePrompt?: PromptSpec }[];
  scenario: PromptSpec | null;
  /** Stored documents in the window by doc type (fetched or not). */
  stored: Record<string, number>;
  /** Stored analyses by `<prompt id>@<version>` (core: scope core; client: scope = tenant, keyed `<id>@<version>`). */
  cached: Record<string, number>;
}): { rows: PlanRow[]; calls: number; worstInr: number; analyseWorstInr: number } {
  const { settings } = o;
  const doc = (p: PromptSpec) => Math.min(p.maxInputPages * o.bytesPerPage, o.maxDocBytes);
  const call = (p: PromptSpec, inputBytes: number) =>
    worstCaseInr(settings, settings.models[p.modelTier], inputBytes + Buffer.byteLength(p.system + p.user), p.maxOutputTokens ?? settings.max_output_tokens);
  const rows: PlanRow[] = [];
  const add = (stage: PlanRow['stage'], item: string, key: string, projected: number, perCallInr: number) => {
    const cached = Math.min(o.cached[key] ?? 0, projected);
    const calls = projected - cached;
    rows.push({ stage, item, calls, cached, perCallInr, worstInr: calls * perCallInr });
  };
  for (const p of o.core) {
    const projected = p.appliesTo.reduce((n, t) => n + Math.max(o.stocks * o.quarters, o.stored[t] ?? 0), 0);
    add('analyse', `${p.id}@${p.version}`, `${p.id}@${p.version}`, projected, call(p, doc(p)));
  }
  for (const c of o.clients) {
    const coreOut = (c.corePrompt?.maxOutputTokens ?? settings.max_output_tokens) * CORE_OUTPUT_BYTES_PER_TOKEN;
    add('client', `${c.tenant} ${c.prompt.id}@${c.prompt.version}`, `${c.prompt.id}@${c.prompt.version}`, c.stocks * o.quarters, call(c.prompt, doc(c.prompt) + coreOut));
  }
  if (o.scenario) add('scenarios', `${o.scenario.id}@${o.scenario.version}`, `${o.scenario.id}@${o.scenario.version}`, o.stocks, call(o.scenario, SCENARIO_SIGNAL_BYTES));
  const sum = (rs: PlanRow[]) => rs.reduce((s, r) => s + r.worstInr, 0);
  return {
    rows,
    calls: rows.reduce((n, r) => n + r.calls, 0),
    worstInr: sum(rows),
    analyseWorstInr: sum(rows.filter((r) => r.stage !== 'scenarios')),
  };
}
