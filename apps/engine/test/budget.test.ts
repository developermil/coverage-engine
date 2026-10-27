import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { MemoryAnalysisRepo } from '../src/analyse/analyse.ts';
import { budgetFor, loadLlmSettings } from '../src/config/settings.ts';
import { AnthropicLLMClient, type CreateMessage } from '../src/llm/anthropic.ts';
import { parsePrompt } from '../src/llm/prompt.ts';
import { MemorySpendRepo, RunSpendRepo } from '../src/llm/spend.ts';
import { LlmFatalError } from '../src/llm/types.ts';
import type { DocType } from '../src/sources/types.ts';
import { runAnalyse } from '../src/stages/analyse.ts';
import { MemoryAnalyseStageRepo } from '../src/stages/memory-analyse-repo.ts';
import { stopMessage } from '../src/stop.ts';

const settings = loadLlmSettings();
const NOW = () => new Date('2026-10-23T10:00:00Z'); // 15:30 IST
const DAY = '2026-10-23';
const PROMPT = parsePrompt(`
id: any_doc
version: 1
applies_to: [RESULTS, TRANSCRIPT, ANNUAL_REPORT, OTHER, INVESTOR_PPT]
model_tier: analysis
max_input_pages: 40
system: sys
user: "{{stock.name}} {{doc.text}}"
output_schema: {type: object, additionalProperties: false, required: [qual_signals], properties: {qual_signals: {type: array, maxItems: 0}}}
`);
const stock = { name: 'S', nseSymbol: 'S' };

function reply(usage = { input_tokens: 2000, output_tokens: 300 }) {
  return { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"qual_signals": []}' }], usage } as unknown as Awaited<ReturnType<CreateMessage>>;
}

/** 150 documents in mixed order: 30 RESULTS, 10 TRANSCRIPT, 50 ANNUAL_REPORT, 50 OTHER, 10 INVESTOR_PPT (≈ a results-season day). */
function day150() {
  const counts: [DocType, number][] = [['RESULTS', 30], ['TRANSCRIPT', 10], ['ANNUAL_REPORT', 50], ['OTHER', 50], ['INVESTOR_PPT', 10]];
  const types = counts.flatMap(([t, n]) => Array<DocType>(n).fill(t));
  let seed = 7; // deterministic shuffle, so RESULTS are not listed first
  for (let i = types.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    const j = seed % (i + 1);
    [types[i], types[j]] = [types[j]!, types[i]!];
  }
  const repo = new MemoryAnalyseStageRepo();
  types.forEach((docType, i) => repo.add({ sha256: i.toString(16).padStart(64, '0'), docType, stock, pages: [`doc ${i + 1} ${docType} text`] }));
  return repo;
}

describe('budget guard + priority queue (B-14, I4 / F4)', () => {
  it('done_when: simulated 150-doc day with cap ₹50: spend ≤ ₹50.00, all RESULTS before any AR, backlog = unprocessed', async () => {
    const repo = day150();
    const spend = new MemorySpendRepo();
    const order: DocType[] = [];
    const create: CreateMessage = async (params) => {
      const text = JSON.stringify(params.messages);
      order.push(text.match(/doc \d+ (\w+) text/)![1] as DocType);
      return reply();
    };
    const llm = new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: 50 }, spend, create, now: NOW, log: () => {} });
    const logs: string[] = [];
    // D40: reserve with the shipped results_summary cap (4000), not the 16000 config default
    const r = await runAnalyse({ prompts: [{ ...PROMPT, maxOutputTokens: 4000 }], llm, repo, analyses: new MemoryAnalysisRepo(), log: (m) => logs.push(m) });

    const spent = await spend.spentInr(DAY);
    const unprocessed = repo.rows.filter((x) => x.status === 'extracted').length;
    const lastResults = order.lastIndexOf('RESULTS');
    const firstAr = order.indexOf('ANNUAL_REPORT');
    console.log(
      `B-14: docs=${repo.rows.length} cap=₹50 spent=₹${spent.toFixed(2)} calls=${order.length} ` +
        `processed RESULTS=${order.filter((t) => t === 'RESULTS').length}/30 TRANSCRIPT=${order.filter((t) => t === 'TRANSCRIPT').length}/10 AR=${order.filter((t) => t === 'ANNUAL_REPORT').length}/50 ` +
        `last RESULTS call #${lastResults + 1}, first AR call #${firstAr + 1}; backlog reported=${r.backlog} unprocessed=${unprocessed}`,
    );
    expect(repo.rows).toHaveLength(150);
    expect(spent).toBeLessThanOrEqual(50);
    expect(order.filter((t) => t === 'RESULTS')).toHaveLength(30);
    expect(firstAr).toBeGreaterThan(lastResults); // non-vacuous: some AR were processed, all after the last RESULTS
    expect(order.slice(0, 40)).toEqual([...Array<DocType>(30).fill('RESULTS'), ...Array<DocType>(10).fill('TRANSCRIPT')]);
    expect(r.backlog).toBeGreaterThan(0);
    expect(r.backlog).toBe(unprocessed);
    expect(r.ok).toBe(true);
    expect(logs.some((l) => /^budget: .*deferred to the next run/.test(l))).toBe(true);
  });

  it('refuses a call whose worst-case cost would take spend past the cap, not only once spend reaches it', async () => {
    const spend = new MemorySpendRepo();
    await spend.addInr(DAY, 45); // ₹5 left; one call may cost up to max_output_tokens × output price ≈ ₹16.6
    let sent = 0;
    const llm = new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: 50 }, spend, create: async () => (sent++, reply()), now: NOW, log: () => {} });
    const repo = new MemoryAnalyseStageRepo();
    repo.add({ sha256: 'a'.repeat(64), docType: 'RESULTS', stock, pages: ['p'] });
    const r = await runAnalyse({ prompts: [PROMPT], llm, repo, analyses: new MemoryAnalysisRepo(), log: () => {} });
    expect(sent).toBe(0);
    expect(r.backlog).toBe(1);
    expect(await spend.spentInr(DAY)).toBe(45);
  });

  it("the reserve uses the prompt's own max_output_tokens (B-14b / D40)", async () => {
    const spend = new MemorySpendRepo();
    await spend.addInr(DAY, 45); // ₹5 left: too little for a 16000-token reserve (≈ ₹16.6), enough for 4000 (≈ ₹4.2)
    let sent = 0;
    const llm = new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: 50 }, spend, create: async () => (sent++, reply()), now: NOW, log: () => {} });
    const repo = new MemoryAnalyseStageRepo();
    repo.add({ sha256: 'a'.repeat(64), docType: 'RESULTS', stock, pages: ['p'] });
    const r = await runAnalyse({ prompts: [{ ...PROMPT, maxOutputTokens: 4000 }], llm, repo, analyses: new MemoryAnalysisRepo(), log: () => {} });
    expect(sent).toBe(1);
    expect(r.backlog).toBe(0);
  });

  it('a billing error stops the run with one STOPPED line and no retry', async () => {
    const billing = new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, 'Your credit balance is too low to access the Anthropic API.', new Headers());
    let sent = 0;
    const llm = new AnthropicLLMClient({ settings, spend: new MemorySpendRepo(), create: async () => { sent++; throw billing; }, now: NOW, log: () => {} });
    const repo = day150();
    const err = await runAnalyse({ prompts: [PROMPT], llm, repo, analyses: new MemoryAnalysisRepo(), log: () => {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmFatalError);
    expect(sent).toBe(1);
    const line = stopMessage(err)!;
    expect(line).toMatch(/^STOPPED: .*credit balance is too low/);
    expect(line.split('\n')).toHaveLength(1);
    expect(repo.jobRuns[0]).toMatchObject({ stage: 'analyse', ok: false });
  });

  it('cap and backfill override come from config/settings.yaml', () => {
    expect(settings.budget_inr_daily).toBe(200);
    expect(typeof settings.budget_inr_backfill).toBe('number');
    expect(budgetFor(settings, false)).toBe(settings.budget_inr_daily);
    expect(budgetFor(settings, true)).toBe(settings.budget_inr_backfill);
  });
});

describe('the cap in force is recorded with each day’s spend (session 28, doctor I4)', () => {
  it('a call records the cap it was checked against; the day keeps the largest', async () => {
    const spend = new MemorySpendRepo();
    const call = (cap: number) => new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: cap }, spend, create: async () => reply(), now: NOW, log: () => {} });
    const repo = new MemoryAnalyseStageRepo();
    repo.add({ sha256: 'a'.repeat(64), docType: 'RESULTS', stock, pages: ['p'] });
    await runAnalyse({ prompts: [PROMPT], llm: call(2300), repo, analyses: new MemoryAnalysisRepo(), log: () => {} });
    expect(spend.caps.get(DAY)).toBe(2300);
    await spend.addInr(DAY, 1, 200);
    expect(spend.caps.get(DAY)).toBe(2300);
  });

  it('a per-run cap is recorded as the day total it allows: the day’s other spend + the run cap', async () => {
    const day = new MemorySpendRepo();
    await day.addInr(DAY, 1194.86, 2300);
    const run = new RunSpendRepo(day);
    await run.addInr(DAY, 10, 200);
    await run.addInr(DAY, 20, 200);
    expect(day.caps.get(DAY)).toBe(2300);
    const fresh = new MemorySpendRepo();
    await fresh.addInr(DAY, 150, 200);
    const run2 = new RunSpendRepo(fresh);
    await run2.addInr(DAY, 40, 200);
    expect(fresh.caps.get(DAY)).toBe(350); // ₹150 before the run + its ₹200
  });
});

