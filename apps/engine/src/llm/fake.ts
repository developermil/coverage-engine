import type { z } from 'zod';
import { LlmSchemaError, type LLMClient, type LLMResult, type PromptSpec } from './types.ts';

/** Offline LLMClient for tests: returns the scripted outputs in order (or the responder's answer), validated like the real client. */
export class FakeLLMClient implements LLMClient {
  private readonly outputs: unknown[] | ((prompt: PromptSpec) => unknown);
  calls = 0;
  lastInputs: Record<string, unknown> | undefined;

  private readonly answeredBy: string | undefined;

  /** `answeredBy` stands in for a server-side fallback model answering instead of the requested one. */
  constructor(outputs: unknown[] | ((prompt: PromptSpec) => unknown), answeredBy?: string) {
    this.outputs = typeof outputs === 'function' ? outputs : [...outputs];
    this.answeredBy = answeredBy;
  }

  modelFor(tier: PromptSpec['modelTier']): string {
    return tier === 'analysis' ? 'claude-sonnet-5-5' : 'claude-haiku-5-5';
  }

  async completeJson<T>(prompt: PromptSpec, inputs: Record<string, unknown>, schema: z.ZodType<T>): Promise<LLMResult<T>> {
    this.calls++;
    this.lastInputs = inputs;
    const r = schema.safeParse(typeof this.outputs === 'function' ? this.outputs(prompt) : this.outputs.shift());
    if (!r.success) throw new LlmSchemaError(`${prompt.id}: fake output invalid`);
    return { data: r.data, model: this.answeredBy ?? this.modelFor(prompt.modelTier), inputTokens: 1000, outputTokens: 100, costInr: 0.5, latencyMs: 1, calls: 1 };
  }
}
