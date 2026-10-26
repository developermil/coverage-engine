import type { z } from 'zod';
import type { DocType } from '../sources/types.ts';

/** spec §4: a prompt file in prompts/core (or a tenant overlay later). */
export interface PromptSpec {
  id: string;
  version: number;
  stage?: 'digest'; // B-15: reads stored signals, not a document (appliesTo [], maxInputPages 0); absent = analyse stage
  appliesTo: DocType[];
  modelTier: 'analysis' | 'triage';
  maxInputPages: number;
  maxOutputTokens?: number; // D40: per-prompt output cap; the config default when absent
  system: string;
  user: string; // template: {{path}} and {{path | json}}
  outputSchema: Record<string, unknown>; // JSON Schema sent to the model
}

export interface LLMResult<T> {
  data: T; // zod-parsed
  model: string;
  inputTokens: number;
  outputTokens: number;
  costInr: number;
  latencyMs: number;
  calls: number; // 2 when the repair retry ran
}

/** D4: provider-agnostic. */
export interface LLMClient {
  /** The model a prompt of this tier runs on; part of the analysis cache key (D21). */
  modelFor(tier: PromptSpec['modelTier']): string;
  completeJson<T>(prompt: PromptSpec, inputs: Record<string, unknown>, schema: z.ZodType<T>): Promise<LLMResult<T>>;
}

/** Billing, credit or auth problem: stop the run, show the message, never retry (CLAUDE.md). */
export class LlmFatalError extends Error {}

/** Today's spend reached budget_inr_daily; the call was not sent. */
export class LlmBudgetError extends Error {}

/** The output failed validation twice (once after the repair retry), or the model refused: the analysis failed. */
export class LlmSchemaError extends Error {}
