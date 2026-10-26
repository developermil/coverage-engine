import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AnthropicLLMClient, type CreateMessage } from '../src/llm/anthropic.ts';
import { loadLlmSettings } from '../src/config/settings.ts';
import { costFigures, costInr, fmtFigures, MemorySpendRepo } from '../src/llm/spend.ts';
import { loadPrompt, parsePrompt, render } from '../src/llm/prompt.ts';
import { LlmBudgetError, LlmFatalError, LlmSchemaError } from '../src/llm/types.ts';

const settings = loadLlmSettings();
const NOW = () => new Date('2026-10-23T10:00:00Z'); // 15:30 IST
const PROMPT_YAML = `
id: t
version: 1
applies_to: [RESULTS]
model_tier: analysis
max_input_pages: 40
system: sys
user: "Hi {{stock.name}} {{metrics.prev | json}}"
output_schema: {type: object, additionalProperties: false, required: [n], properties: {n: {type: integer}}}
`;
const PROMPT = parsePrompt(PROMPT_YAML);
const Schema = z.object({ n: z.number().int().max(10) });

function reply(text: string, usage = { input_tokens: 1000, output_tokens: 100 }) {
  return { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage } as unknown as Awaited<ReturnType<CreateMessage>>;
}

function client(answers: (() => unknown)[], spend = new MemorySpendRepo()) {
  const sent: Parameters<CreateMessage>[0][] = [];
  const create: CreateMessage = async (params) => {
    sent.push(structuredClone(params));
    const next = answers.shift();
    if (!next) throw new Error('no scripted answer');
    return next() as Awaited<ReturnType<CreateMessage>>;
  };
  return { llm: new AnthropicLLMClient({ settings, spend, create, now: NOW, log: () => {} }), sent, spend };
}

describe('config/settings.yaml (B-09)', () => {
  it('Sonnet 5.5 for analysis, prices in config, ₹200/day cap', () => {
    expect(settings.models.analysis).toBe('claude-sonnet-5-5');
    expect(settings.prices_usd_per_mtok['claude-sonnet-5-5']).toEqual({ input: 2, output: 10 });
    expect(settings.budget_inr_daily).toBe(200);
    expect([settings.usd_inr, settings.gst, settings.batch_price]).toEqual([95, 0.18, 0.5]); // Milind, 26 Oct: ₹95/$
  });

  it('every estimate has three figures: $ (API, pre-GST), ₹ at usd_inr, ₹ incl 18% GST; batch = 50 % of the API price', () => {
    // 1 M input + 0.1 M output on Sonnet 5.5 = $2 + $1 = $3
    expect(costFigures(settings, 'claude-sonnet-5-5', 1e6, 1e5)).toMatchObject({ usd: 3, inr: 285, inrGst: expect.closeTo(336.3, 9) });
    expect(costFigures(settings, 'claude-sonnet-5-5', 1e6, 1e5, { batch: true })).toMatchObject({ usd: 1.5, inr: 142.5, inrGst: expect.closeTo(168.15, 9) });
    expect(costInr(settings, 'claude-sonnet-5-5', 1e6, 1e5).inr).toBeCloseTo(336.3, 9); // caps compare the incl-GST figure
    expect(fmtFigures(settings, { usd: 3, inr: 285, inrGst: 336.3 })).toBe('$3.00 (API, pre-GST) · ₹285 at ₹95/$ · ₹336 incl 18% GST');
  });
});

describe('prompt loader (B-09, spec §4)', () => {
  it('loads prompts/core/results_summary.yaml v3', () => {
    const p = loadPrompt('results_summary');
    expect([p.id, p.version, p.modelTier, p.maxInputPages]).toEqual(['results_summary', 3, 'analysis', 40]);
    expect(p.appliesTo).toContain('RESULTS');
    expect(p.maxOutputTokens).toBe(4000); // B-14b / D40
  });

  it('max_output_tokens is optional, a positive int ≤ 16000 (B-14b / D40)', () => {
    const base = PROMPT_YAML.replace('max_input_pages: 40', 'max_input_pages: 40\nmax_output_tokens: X');
    expect(parsePrompt(PROMPT_YAML).maxOutputTokens).toBeUndefined();
    expect(parsePrompt(base.replace('X', '16000')).maxOutputTokens).toBe(16000);
    for (const bad of ['0', '-5', '16001', '1.5', 'lots']) expect(() => parsePrompt(base.replace('X', bad)), bad).toThrow(/max_output_tokens/);
  });

  it('sends the per-prompt max_output_tokens, or the config default when the prompt has none', async () => {
    const own = parsePrompt(PROMPT_YAML.replace('max_input_pages: 40', 'max_input_pages: 40\nmax_output_tokens: 4000'));
    const { llm, sent } = client([() => reply('{"n": 3}'), () => reply('{"n": 3}')]);
    await llm.completeJson(own, { stock: { name: 'HUL' }, metrics: { prev: {} } }, Schema);
    await llm.completeJson(PROMPT, { stock: { name: 'HUL' }, metrics: { prev: {} } }, Schema);
    expect(sent.map((x) => x.max_tokens)).toEqual([4000, settings.max_output_tokens]);
  });

  it('renders {{path}} and {{path | json}}; a missing input throws', () => {
    expect(render('Hi {{stock.name}} {{metrics.prev | json}}', { stock: { name: 'HUL' }, metrics: { prev: { a: 1 } } })).toBe('Hi HUL {"a":1}');
    expect(() => render('{{doc.text}}', {})).toThrow(/doc\.text/);
  });
});

describe('AnthropicLLMClient (B-09, D4)', () => {
  it('parses + zod-validates the JSON, computes cost from usage tokens and logs spend in INR', async () => {
    const { llm, sent, spend } = client([() => reply('{"n": 3}', { input_tokens: 100_000, output_tokens: 10_000 })]);
    const r = await llm.completeJson(PROMPT, { stock: { name: 'HUL' }, metrics: { prev: {} } }, Schema);
    expect(r.data).toEqual({ n: 3 });
    // 0.1 MTok in × $2 + 0.01 MTok out × $10 = $0.30 → × ₹95 × 1.18 GST = ₹33.63 (was ₹31.152 at ₹88)
    expect(r.costInr).toBeCloseTo(33.63, 6);
    expect(await spend.spentInr('2026-10-23')).toBeCloseTo(33.63, 6);
    expect(sent[0]!.model).toBe('claude-sonnet-5-5');
    expect(sent[0]!.output_config?.format).toMatchObject({ type: 'json_schema' });
    expect(r.calls).toBe(1);
  });

  it('a fallback model that answered is reported and priced as that model', async () => {
    const fallback = { ...reply('{"n": 3}', { input_tokens: 100_000, output_tokens: 10_000 }), model: 'claude-opus-4-8' };
    const { llm, sent } = client([() => fallback]);
    const r = await llm.completeJson(PROMPT, { stock: { name: 'HUL' }, metrics: { prev: {} } }, Schema);
    expect(sent[0]!.model).toBe('claude-sonnet-5-5');
    expect(r.model).toBe('claude-opus-4-8');
    // 0.1 × $5 + 0.01 × $25 = $0.75 → × ₹95 × 1.18 = ₹84.075 (was ₹77.88 at ₹88)
    expect(r.costInr).toBeCloseTo(84.075, 6);
  });

  it('schema failure → one repair retry with the zod error → ok', async () => {
    const { llm, sent } = client([() => reply('{"n": 99}'), () => reply('{"n": 9}')]);
    const r = await llm.completeJson(PROMPT, { stock: { name: 'x' }, metrics: { prev: {} } }, Schema);
    expect(r.data).toEqual({ n: 9 });
    expect(r.calls).toBe(2);
    const repair = JSON.stringify(sent[1]!.messages.at(-1));
    expect(repair).toMatch(/failed validation/);
    expect(repair).toMatch(/n/);
  });

  it('schema failure twice → LlmSchemaError (analysis failed), no third call', async () => {
    const { llm, sent } = client([() => reply('{"n": 99}'), () => reply('not json')]);
    await expect(llm.completeJson(PROMPT, { stock: { name: 'x' }, metrics: { prev: {} } }, Schema)).rejects.toBeInstanceOf(LlmSchemaError);
    expect(sent).toHaveLength(2);
  });

  it('billing / credit / auth errors are fatal and not retried', async () => {
    const billing = new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, 'Your credit balance is too low to access the Anthropic API.', new Headers());
    const auth = new Anthropic.AuthenticationError(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'invalid x-api-key', new Headers());
    for (const err of [billing, auth]) {
      const { llm, sent } = client([() => { throw err; }, () => reply('{"n": 1}')]);
      const p = llm.completeJson(PROMPT, { stock: { name: 'x' }, metrics: { prev: {} } }, Schema);
      await expect(p).rejects.toBeInstanceOf(LlmFatalError);
      await expect(p).rejects.toThrow(/credit balance|invalid x-api-key/);
      expect(sent).toHaveLength(1);
    }
  });

  it('refuses new calls once today’s spend reaches budget_inr_daily', async () => {
    const spend = new MemorySpendRepo();
    await spend.addInr('2026-10-23', settings.budget_inr_daily);
    const { llm, sent } = client([() => reply('{"n": 1}')], spend);
    await expect(llm.completeJson(PROMPT, { stock: { name: 'x' }, metrics: { prev: {} } }, Schema)).rejects.toBeInstanceOf(LlmBudgetError);
    expect(sent).toHaveLength(0);
  });
});
