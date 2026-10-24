import { loadEnv } from '@ce/db';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadLlmSettings } from '../src/config/settings.ts';
import { AnthropicLLMClient } from '../src/llm/anthropic.ts';
import { parsePrompt } from '../src/llm/prompt.ts';
import { MemorySpendRepo } from '../src/llm/spend.ts';

// Live: the one test that makes a real Anthropic call (a few hundred tokens). Run with `pnpm test:live llm`.
describe('Anthropic live (B-09)', () => {
  it('one structured call returns zod-valid JSON and a cost > 0', async () => {
    loadEnv(); // ANTHROPIC_API_KEY from .env only
    const settings = loadLlmSettings();
    const spend = new MemorySpendRepo();
    const llm = new AnthropicLLMClient({ settings, spend });
    const prompt = parsePrompt(`
id: live_ping
version: 1
applies_to: [OTHER]
model_tier: analysis
max_input_pages: 1
system: Answer with JSON only.
user: "What is {{a}} + {{b}}?"
output_schema: {type: object, additionalProperties: false, required: [sum], properties: {sum: {type: integer}}}
`);
    const r = await llm.completeJson(prompt, { a: 2, b: 3 }, z.object({ sum: z.number().int() }));
    console.log(`live: model ${r.model}, tokens ${r.inputTokens}/${r.outputTokens}, ₹${r.costInr.toFixed(4)}, ${r.latencyMs} ms`);
    expect(r.data.sum).toBe(5);
    expect(r.costInr).toBeGreaterThan(0);
  }, 120_000);
});
