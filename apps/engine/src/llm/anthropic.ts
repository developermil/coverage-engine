import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { LlmSettings } from '../config/settings.ts';
import { render } from './prompt.ts';
import { costInr, istDate, worstCaseInr, type SpendRepo } from './spend.ts';
import { LlmBudgetError, LlmFatalError, LlmSchemaError, type LLMClient, type LLMResult, type PromptSpec } from './types.ts';

type Messages = Anthropic['beta']['messages'];
export type CreateMessage = (params: Parameters<Messages['create']>[0] & { stream?: false }) => Promise<Anthropic.Beta.BetaMessage>;

/** Billing / credit / auth / permission: the run stops. The SDK's own retries cover 408/409/429/5xx only. */
export function fatal(err: unknown): LlmFatalError | null {
  if (!(err instanceof Anthropic.APIError)) return null;
  const type = (err as { type?: string }).type;
  const credit = err instanceof Anthropic.BadRequestError && /credit balance|billing/i.test(err.message);
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError || err.status === 402 || type === 'billing_error' || credit) {
    return new LlmFatalError(`Anthropic API ${err.status ?? ''}: ${err.message}`); // the SDK message never contains the key
  }
  return null;
}

export const BETAS = ['server-side-fallback-2026-07-01'];

/** The Messages API request of one call (shared by the direct and the batch path, D81: same prompt, same params). */
export function messageParams(settings: LlmSettings, model: string, prompt: PromptSpec, messages: Anthropic.Beta.BetaMessageParam[]) {
  return {
    model,
    max_tokens: prompt.maxOutputTokens ?? settings.max_output_tokens,
    system: prompt.system,
    messages,
    output_config: { effort: settings.effort, format: { type: 'json_schema' as const, schema: prompt.outputSchema } },
    fallbacks: 'default' as const, // a refusal is re-run server-side on Anthropic's recommended fallback model
  };
}

/** The bytes D39 reserves for: system + messages as sent. */
export const requestBytes = (prompt: PromptSpec, messages: Anthropic.Beta.BetaMessageParam[]) => Buffer.byteLength(prompt.system + JSON.stringify(messages));

/** A model answer → the zod-checked data, or why it failed (refusal, not JSON, schema). No repair here. */
export function parseAnswer<T>(prompt: PromptSpec, res: Pick<Anthropic.Beta.BetaMessage, 'content' | 'stop_reason' | 'stop_details'>, schema: z.ZodType<T>): { ok: true; data: T } | { ok: false; refusal: boolean; error: string } {
  if (res.stop_reason === 'refusal') return { ok: false, refusal: true, error: `${prompt.id}: model refused (${res.stop_details?.category ?? 'no category'})` };
  const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, refusal: false, error: `not JSON (stop_reason ${res.stop_reason}): ${text.slice(0, 200)}` };
  }
  const r = schema.safeParse(json);
  return r.success ? { ok: true, data: r.data } : { ok: false, refusal: false, error: z.prettifyError(r.error) };
}

/** D4 provider #1: Anthropic Messages API, JSON-schema structured output, zod validation, 1 repair retry. */
export class AnthropicLLMClient implements LLMClient {
  private readonly settings: LlmSettings;
  private readonly spend: SpendRepo;
  private readonly create: CreateMessage;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;

  constructor(opts: { settings: LlmSettings; spend: SpendRepo; create?: CreateMessage; now?: () => Date; log?: (msg: string) => void }) {
    this.settings = opts.settings;
    this.spend = opts.spend;
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((m) => console.error(m));
    if (opts.create) this.create = opts.create;
    else {
      const client = new Anthropic(); // ANTHROPIC_API_KEY from .env via loadEnv(); never logged
      this.create = (params) => client.beta.messages.create(params);
    }
  }

  modelFor(tier: PromptSpec['modelTier']): string {
    return this.settings.models[tier];
  }

  async completeJson<T>(prompt: PromptSpec, inputs: Record<string, unknown>, schema: z.ZodType<T>): Promise<LLMResult<T>> {
    const model = this.modelFor(prompt.modelTier);
    const maxTokens = prompt.maxOutputTokens ?? this.settings.max_output_tokens;
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: render(prompt.user, inputs) }];
    const total = { inputTokens: 0, outputTokens: 0, costInr: 0, latencyMs: 0, calls: 0, model };
    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const date = istDate(this.now());
      const spent = await this.spend.spentInr(date);
      const cap = this.settings.budget_inr_daily;
      const reserve = worstCaseInr(this.settings, model, requestBytes(prompt, messages), maxTokens);
      if (spent + reserve > cap) {
        throw new LlmBudgetError(`LLM budget reached: ₹${spent.toFixed(2)} spent + ₹${reserve.toFixed(2)} worst case for the next call > ₹${cap} on ${date}; call not sent`);
      }
      const t0 = Date.now();
      let res: Anthropic.Beta.BetaMessage;
      try {
        res = await this.create({ ...messageParams(this.settings, model, prompt, messages), betas: BETAS });
      } catch (err) {
        throw fatal(err) ?? err;
      }
      const { inr, priced } = costInr(this.settings, res.model, res.usage.input_tokens, res.usage.output_tokens);
      if (priced !== res.model) this.log(`llm: no price for ${res.model}; priced as ${priced}`);
      if (inr > reserve) this.log(`llm: WARNING ${prompt.id} cost ₹${inr.toFixed(2)} > reserved ₹${reserve.toFixed(2)} (input tokenised under 2 bytes/token)`);
      await this.spend.addInr(date, inr, cap);
      Object.assign(total, {
        inputTokens: total.inputTokens + res.usage.input_tokens,
        outputTokens: total.outputTokens + res.usage.output_tokens,
        costInr: total.costInr + inr,
        latencyMs: total.latencyMs + (Date.now() - t0),
        calls: total.calls + 1,
        model: res.model,
      });
      const a = parseAnswer(prompt, res, schema);
      if (a.ok) return { data: a.data, ...total };
      if (a.refusal) throw new LlmSchemaError(a.error);
      lastError = a.error;
      if (attempt === 0) {
        this.log(`llm: ${prompt.id} v${prompt.version} output failed validation, repair retry: ${lastError.slice(0, 300)}`);
        messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
        messages.push({ role: 'user', content: `Your JSON failed validation:
${lastError}
Return the corrected JSON only.` });
      }
    }
    throw new LlmSchemaError(`${prompt.id} v${prompt.version}: output invalid after 1 repair retry: ${lastError.slice(0, 500)}`);
  }
}
