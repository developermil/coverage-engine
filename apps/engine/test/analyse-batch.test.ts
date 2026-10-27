import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { MemoryAnalysisRepo, type ResultsSummary } from '../src/analyse/analyse.ts';
import { loadLlmSettings } from '../src/config/settings.ts';
import { parseClientPrompt } from '../src/llm/client-prompt.ts';
import { BatchSubmitError, FakeBatchApi, type BatchResult } from '../src/llm/batch.ts';
import { loadPrompt } from '../src/llm/prompt.ts';
import { MemorySpendRepo, worstCaseInr } from '../src/llm/spend.ts';
import { LlmFatalError } from '../src/llm/types.ts';
import { collectBatch, MemoryBatchRepo, submitBatch } from '../src/stages/analyse-batch.ts';
import { MemoryAnalyseStageRepo } from '../src/stages/memory-analyse-repo.ts';
import { stopMessage } from '../src/stop.ts';

// D81: the Message Batches API for the backfill. Same prompts, same cache keys, same zod validation as a direct call;
// reserved and priced at the batch price (50 %). No real call: a fake batch API stands in for Anthropic.

const settings = { ...loadLlmSettings(), budget_inr_daily: 1000 };
const NOW = () => new Date('2026-10-27T10:00:00Z'); // 15:30 IST
const DAY = '2026-10-27';
const CORE = loadPrompt('results_summary');
const OUTPUT: ResultsSummary = { headline: 'h', drivers: [], guidance: 'none', red_flags: [], sector_metrics: [], qual_signals: [] };
const CLIENT = parseClientPrompt(`id: acme_checklist
layer: client
extends: results_summary
version: 2
questions:
  - { id: growth, text: "Growth outlook?" }
output_sections: [checklist_answers]
system: |
  Answer each question from the document only.
user: |
  {{stock.name}} questions: {{questions}}
  Core analysis: {{core.output | json}}
  {{doc.text}}
`, [CORE]);
const ANSWERS = { checklist_answers: [{ question_id: 'growth', addressed: false, answer: '', page: 0, quote: '' }] };

const message = (output: unknown, usage = { input_tokens: 10_000, output_tokens: 1_000 }): BatchResult => ({
  type: 'succeeded',
  message: { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(output) }], usage } as unknown as Anthropic.Beta.BetaMessage,
});

function docs(n: number) {
  const repo = new MemoryAnalyseStageRepo();
  for (let i = 0; i < n; i++) repo.add({ sha256: String(i + 1).padStart(64, '0'), docType: 'RESULTS', stock: { name: `Bank ${i + 1}`, nseSymbol: `B${i + 1}` }, stockId: 1, pages: [`Q2 FY27 results of bank ${i + 1}.`] });
  return repo;
}

function setup(n: number, results: (customId: string, params: unknown) => BatchResult = () => message(OUTPUT)) {
  return { repo: docs(n), api: new FakeBatchApi(results), batches: new MemoryBatchRepo(), analyses: new MemoryAnalysisRepo(), spend: new MemorySpendRepo(), settings, now: NOW, log: () => {} };
}

describe('Batch API mode for the backfill (D81)', () => {
  it('submit → collect round trip: one batch with every pending call, the id stored, results validated and cached like a direct call', async () => {
    const s = setup(3);
    const sub = await submitBatch({ ...s, prompts: [CORE] });
    expect(sub).toMatchObject({ batchId: 'msgbatch_fake_1', submitted: 3, cached: 0, open: 0, backlog: 0 });
    expect(s.api.created).toHaveLength(1);
    expect(s.api.created[0]!.map((r) => r.params.model)).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5']);
    // the same request a direct call sends: system, rendered user text, JSON-schema output, prompt's own max tokens
    expect(s.api.created[0]![0]!.params).toMatchObject({ system: CORE.system, max_tokens: CORE.maxOutputTokens ?? settings.max_output_tokens, output_config: { format: { type: 'json_schema' } } });
    expect(JSON.stringify(s.api.created[0]![0]!.params.messages)).toContain('Q2 FY27 results of bank 1.');
    expect((await s.batches.open()).map((b) => b.id)).toEqual(['msgbatch_fake_1']);
    expect(await s.spend.spentInr(DAY)).toBe(0); // nothing is spent until results arrive

    s.api.status = 'in_progress';
    expect(await collectBatch({ ...s, prompts: [CORE] })).toMatchObject({ inProgress: 1, stored: 0 });
    s.api.status = 'ended';
    const col = await collectBatch({ ...s, prompts: [CORE] });
    expect(col).toMatchObject({ collected: 1, stored: 3, failed: 0 });
    expect(s.analyses.rows.map((r) => [r.docSha256.slice(-1), r.promptId, r.promptVersion, r.model, r.scope, r.layer ?? 'core'])).toEqual([
      ['1', 'results_summary', CORE.version, 'claude-sonnet-5-5', 'core', 'core'],
      ['2', 'results_summary', CORE.version, 'claude-sonnet-5-5', 'core', 'core'],
      ['3', 'results_summary', CORE.version, 'claude-sonnet-5-5', 'core', 'core'],
    ]);
    // batch price: 10k in × $2 + 1k out × $10 = $0.03 → × 0.5 = $0.015 → × ₹95 × 1.18 = ₹1.68150 per item
    expect(s.analyses.rows[0]!.costInr).toBeCloseTo(1.6815, 9);
    expect(await s.spend.spentInr(DAY)).toBeCloseTo(3 * 1.6815, 9);
    expect(s.repo.rows.map((r) => r.status)).toEqual(['analysed', 'analysed', 'analysed']);
    expect(await s.batches.open()).toEqual([]);
  });

  it('--ids: only those documents go in; --dry-run: the same calls and worst case, nothing sent or stored (live proof, session 26)', async () => {
    const s = setup(5);
    const dry = await submitBatch({ ...s, prompts: [CORE], ids: [2, 4], dryRun: true });
    expect(dry).toMatchObject({ batchId: null, submitted: 2, backlog: 0 });
    expect(dry.reserveInr).toBeGreaterThan(0);
    expect([s.api.created.length, (await s.batches.open()).length]).toEqual([0, 0]);
    const sub = await submitBatch({ ...s, prompts: [CORE], ids: [2, 4] });
    expect([sub.submitted, sub.reserveInr]).toEqual([2, dry.reserveInr]);
    expect(s.api.created[0]!.map((r) => JSON.stringify(r.params.messages).match(/bank (\d)/)![1])).toEqual(['2', '4']);
  });

  it('batch requests carry no `fallbacks` (400 from the Batches API, 27 Oct); everything else as a direct call (D85)', async () => {
    const s = setup(1);
    await submitBatch({ ...s, prompts: [CORE] });
    const params = s.api.created[0]![0]!.params as Record<string, unknown>;
    expect('fallbacks' in params).toBe(false);
    expect(params).toMatchObject({ model: 'claude-sonnet-5-5', system: CORE.system });
  });

  it('a partial failure: 1 of 3 items errors → it stays pending (no row, next submit sends it again), 2 are stored', async () => {
    const s = setup(3, (id) => (id === 'r1' ? { type: 'errored', error: { type: 'api_error', message: 'overloaded' } } : message(OUTPUT)));
    await submitBatch({ ...s, prompts: [CORE] });
    const col = await collectBatch({ ...s, prompts: [CORE] });
    expect(col).toMatchObject({ stored: 2, failed: 1 });
    expect(col.errors).toEqual([expect.stringMatching(/r1 .*errored: api_error overloaded/)]);
    expect(s.analyses.rows.map((r) => r.docSha256.slice(-1))).toEqual(['1', '3']);
    expect(s.repo.rows.map((r) => r.status)).toEqual(['analysed', 'extracted', 'analysed']);
    const again = await submitBatch({ ...s, prompts: [CORE] });
    expect(again).toMatchObject({ submitted: 1, cached: 2 });
    expect(JSON.stringify(s.api.created[1]![0]!.params.messages)).toContain('bank 2.');
  });

  it('expired, canceled and invalid output (no repair in a batch) stay pending too', async () => {
    const by: Record<string, BatchResult> = { r0: { type: 'expired' }, r1: { type: 'canceled' }, r2: message({ headline: 42 }) };
    const s = setup(3, (id) => by[id]!);
    await submitBatch({ ...s, prompts: [CORE] });
    const col = await collectBatch({ ...s, prompts: [CORE] });
    expect(col).toMatchObject({ stored: 0, failed: 3 });
    expect(s.analyses.rows).toEqual([]);
    expect(await s.spend.spentInr(DAY)).toBeCloseTo(1.6815, 9); // the invalid answer was billed; expired/canceled were not
    expect((await submitBatch({ ...s, prompts: [CORE] })).submitted).toBe(3);
  });

  it('a re-run submits 0 for cached items and 0 for items already in an open batch; no batch is created for nothing', async () => {
    const s = setup(2);
    await submitBatch({ ...s, prompts: [CORE] });
    expect(await submitBatch({ ...s, prompts: [CORE] })).toMatchObject({ batchId: null, submitted: 0, open: 2 });
    await collectBatch({ ...s, prompts: [CORE] });
    expect(await submitBatch({ ...s, prompts: [CORE] })).toMatchObject({ batchId: null, submitted: 0, cached: 2, open: 0 });
    expect(s.api.created).toHaveLength(1);
  });

  it('D39 in batch mode: reserved at the batch price (50 %); the cap counts spend plus open reservations; the rest is backlog', async () => {
    const s = setup(3);
    const sub = await submitBatch({ ...s, prompts: [CORE] });
    const req = s.api.created[0]![0]!.params;
    const bytes = Buffer.byteLength(CORE.system + JSON.stringify(req.messages));
    const standard = worstCaseInr(settings, 'claude-sonnet-5-5', bytes, req.max_tokens);
    expect(sub.reserveInr / 3).toBeCloseTo(standard * 0.5, 9);
    expect(sub.reserveStandardInr / 3).toBeCloseTo(standard, 9);
    expect((await s.batches.open())[0]!.reserveInr).toBeCloseTo(sub.reserveInr, 9);

    // a cap that fits 2 items at the batch price (and only 1 at the standard price)
    const t = setup(3);
    const cap = standard * 0.5 * 2 + 0.01;
    const two = await submitBatch({ ...t, settings: { ...settings, budget_inr_daily: cap }, prompts: [CORE] });
    expect(two).toMatchObject({ submitted: 2, backlog: 1 });
    // a second submit before collect: the open reservation counts, so nothing more fits
    t.repo.add({ sha256: 'f'.repeat(64), docType: 'RESULTS', stock: { name: 'X', nseSymbol: 'X' }, pages: ['x'] });
    expect(await submitBatch({ ...t, settings: { ...settings, budget_inr_daily: cap }, prompts: [CORE] })).toMatchObject({ submitted: 0, backlog: 2 });
  });

  it('a billing error on submit stops with one STOPPED line and no retry; nothing is stored as open', async () => {
    const s = setup(3);
    const billing = new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, 'Your credit balance is too low to access the Anthropic API.', new Headers());
    s.api.createError = billing;
    const err = await submitBatch({ ...s, prompts: [CORE] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmFatalError);
    expect(s.api.createCalls).toBe(1);
    expect(stopMessage(err)!.split('\n')).toEqual([expect.stringMatching(/^STOPPED: .*credit balance is too low/)]);
    expect(await s.batches.open()).toEqual([]);
  });

  it('a non-billing 400 on submit (D85: `fallbacks` rejected) stops with one STOPPED line, job_run failed, no retry (D89)', async () => {
    const s = setup(3);
    const msg = 'requests[0] (custom_id=\'r0\'): The `fallbacks` parameter is not supported for batch requests.';
    s.api.createError = new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: msg } }, msg, new Headers());
    const err = await submitBatch({ ...s, prompts: [CORE] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BatchSubmitError);
    expect(stopMessage(err)!.split('\n')).toEqual([`STOPPED: batch submit 400: ${msg}`]);
    expect(s.api.createCalls).toBe(1);
    expect(await s.batches.open()).toEqual([]);
    expect(s.repo.jobRuns).toEqual([expect.objectContaining({ stage: 'analyse_batch', ok: false, error: `batch submit 400: ${msg}` })]);
  });

  it('a 5xx on submit is the same one STOPPED line (D89)', async () => {
    const s = setup(1);
    s.api.createError = new Anthropic.InternalServerError(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'Overloaded', new Headers());
    const err = await submitBatch({ ...s, prompts: [CORE] }).catch((e: unknown) => e);
    expect(stopMessage(err)).toBe('STOPPED: batch submit 529: Overloaded');
  });

  it('a billing error on an item: the others are stored, then the collect stops (STOPPED, no resubmit)', async () => {
    const s = setup(2, (id) => (id === 'r0' ? { type: 'errored', error: { type: 'billing_error', message: 'credit balance is too low' } } : message(OUTPUT)));
    await submitBatch({ ...s, prompts: [CORE] });
    const err = await collectBatch({ ...s, prompts: [CORE] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmFatalError);
    expect(s.analyses.rows).toHaveLength(1);
    expect(s.api.created).toHaveLength(1);
  });

  it('client layer on a document its core prompt never reads (deck for a results checklist, D66/D67): sent with no core output, as a direct call (D86)', async () => {
    const DECK_CLIENT = parseClientPrompt(`id: acme_deck
layer: client
extends: results_summary
version: 1
source_docs: [INVESTOR_PPT, RESULTS]
questions:
  - { id: growth, text: "Growth outlook?" }
output_sections: [checklist_answers]
system: |
  Answer each question from the document only.
user: |
  {{stock.name}} questions: {{questions}}
  Core analysis: {{core.output | json}}
  {{doc.text}}
`, [CORE]);
    const repo = new MemoryAnalyseStageRepo();
    repo.add({ sha256: '9'.padStart(64, '0'), docType: 'INVESTOR_PPT', stock: { name: 'Bank 1', nseSymbol: 'B1' }, stockId: 1, pages: ['Q2 FY27 deck.'], filedAt: new Date('2026-10-20T10:00:00Z'), pageCount: 1 });
    const s = { ...setup(0, () => message(ANSWERS)), repo };
    const tenants = [{ id: 'acme', stockIds: [1], clients: [DECK_CLIENT] }];
    const sub = await submitBatch({ ...s, prompts: [CORE], tenants });
    expect(sub).toMatchObject({ submitted: 1, waitingForCore: 0 });
    await collectBatch({ ...s, prompts: [CORE], tenants });
    expect(s.analyses.rows.map((r) => [r.promptId, r.scope])).toEqual([['acme_deck', 'acme']]);
  });

  it('client layer: a client call goes in once its core output is cached (its input), same scope and layer as a direct call', async () => {
    const s = setup(1, (_id, params) => message(JSON.stringify(params).includes('questions') && JSON.stringify(params).includes('Growth outlook') ? ANSWERS : OUTPUT));
    const tenants = [{ id: 'acme', stockIds: [1], clients: [CLIENT] }];
    const first = await submitBatch({ ...s, prompts: [CORE], tenants });
    expect(first).toMatchObject({ submitted: 1, waitingForCore: 1 });
    await collectBatch({ ...s, prompts: [CORE], tenants });
    const second = await submitBatch({ ...s, prompts: [CORE], tenants });
    expect(second).toMatchObject({ submitted: 1, waitingForCore: 0, cached: 1 });
    expect(s.api.created[1]![0]!.params.messages[0]!.content).toContain('"headline":"h"'); // the core output is its input
    await collectBatch({ ...s, prompts: [CORE], tenants });
    expect(s.analyses.rows.map((r) => [r.promptId, r.scope, r.layer ?? 'core'])).toEqual([['results_summary', 'core', 'core'], ['acme_checklist', 'acme', 'client']]);
    expect(await submitBatch({ ...s, prompts: [CORE], tenants })).toMatchObject({ submitted: 0, cached: 2 });
  });
});
