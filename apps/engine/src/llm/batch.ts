import Anthropic from '@anthropic-ai/sdk';
import { BETAS, fatal, messageParams } from './anthropic.ts';

/** One request of a Message Batch: our custom_id and the same Messages API params a direct call sends (D81), minus `fallbacks` (D85). */
export interface BatchRequest {
  customId: string;
  params: Omit<ReturnType<typeof messageParams>, 'fallbacks'>;
}

/** D85: a direct call's params without `fallbacks`, which the Batches API rejects (400, 27 Oct). */
export function batchParams(...args: Parameters<typeof messageParams>): BatchRequest['params'] {
  const params: Partial<ReturnType<typeof messageParams>> = messageParams(...args);
  delete params.fallbacks;
  return params as BatchRequest['params'];
}

/** One line of a batch's results, as the Message Batches API returns it. */
export type BatchResult =
  | { type: 'succeeded'; message: Anthropic.Beta.BetaMessage }
  | { type: 'errored'; error: { type: string; message: string } }
  | { type: 'expired' }
  | { type: 'canceled' };

/** D89: any other API error on batch create (a 400 invalid_request, a 5xx): the run stops with one line, nothing is retried. */
export class BatchSubmitError extends Error {}

/** The error create throws: billing/auth → LlmFatalError, another API error → BatchSubmitError, anything else unchanged. */
function submitError(err: unknown): unknown {
  const f = fatal(err);
  if (f || !(err instanceof Anthropic.APIError)) return f ?? err;
  const body = (err.error as { error?: { message?: unknown } } | undefined)?.error?.message;
  return new BatchSubmitError(`batch submit ${err.status ?? '?'}: ${typeof body === 'string' ? body : err.message}`); // the SDK message never contains the key
}

/** D81: the Message Batches API (submit, poll, read results). A billing/auth error on create is an LlmFatalError, another API error a BatchSubmitError. */
export interface BatchApi {
  create(requests: BatchRequest[]): Promise<{ id: string }>;
  poll(id: string): Promise<'in_progress' | 'canceling' | 'ended'>;
  results(id: string): AsyncIterable<{ customId: string; result: BatchResult }>;
}

/** Anthropic's Message Batches API via the SDK's beta client (same betas as a direct call). ANTHROPIC_API_KEY from .env. */
export class AnthropicBatchApi implements BatchApi {
  private readonly client = new Anthropic();

  async create(requests: BatchRequest[]): Promise<{ id: string }> {
    try {
      const b = await this.client.beta.messages.batches.create({ requests: requests.map((r) => ({ custom_id: r.customId, params: r.params })), betas: BETAS });
      return { id: b.id };
    } catch (err) {
      throw submitError(err);
    }
  }

  async poll(id: string) {
    try {
      return (await this.client.beta.messages.batches.retrieve(id, { betas: BETAS })).processing_status;
    } catch (err) {
      throw fatal(err) ?? err;
    }
  }

  async *results(id: string): AsyncIterable<{ customId: string; result: BatchResult }> {
    let lines;
    try {
      lines = await this.client.beta.messages.batches.results(id, { betas: BETAS });
    } catch (err) {
      throw fatal(err) ?? err;
    }
    for await (const line of lines) {
      const r = line.result;
      const result: BatchResult = r.type === 'errored' ? { type: 'errored', error: { type: r.error.error.type, message: r.error.error.message } } : r;
      yield { customId: line.custom_id, result };
    }
  }
}

/** Offline BatchApi for tests: records each created batch; `results` answers each request via the responder. */
export class FakeBatchApi implements BatchApi {
  readonly created: BatchRequest[][] = [];
  createCalls = 0;
  createError: unknown;
  status: 'in_progress' | 'canceling' | 'ended' = 'ended';
  private readonly respond: (customId: string, params: BatchRequest['params']) => BatchResult;

  constructor(respond: (customId: string, params: BatchRequest['params']) => BatchResult) {
    this.respond = respond;
  }

  async create(requests: BatchRequest[]): Promise<{ id: string }> {
    this.createCalls++;
    if (this.createError) throw submitError(this.createError);
    this.created.push(requests);
    return { id: `msgbatch_fake_${this.created.length}` };
  }

  async poll(): Promise<'in_progress' | 'canceling' | 'ended'> {
    return this.status;
  }

  async *results(id: string): AsyncIterable<{ customId: string; result: BatchResult }> {
    const requests = this.created[Number(id.split('_').at(-1)) - 1] ?? [];
    for (const r of requests) yield { customId: r.customId, result: this.respond(r.customId, r.params) };
  }
}
