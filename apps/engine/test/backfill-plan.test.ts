import { describe, expect, it } from 'vitest';
import { BILLING_STOP, planBackfillLlm } from '../src/backfill-plan.ts';
import { loadLlmSettings } from '../src/config/settings.ts';
import { worstCaseInr } from '../src/llm/spend.ts';
import { loadPrompt } from '../src/llm/prompt.ts';

const settings = loadLlmSettings();
const results = loadPrompt('results_summary');
const transcript = loadPrompt('transcript_analysis');
const scenario = loadPrompt('scenario_writer');

describe('backfill LLM plan (dry run, 0 calls)', () => {
  it('one document per type per stock-quarter (or more when stored), cached analyses cost 0, worst case per D39/D40 with the input capped at the largest doc', () => {
    const p = planBackfillLlm({
      stocks: 3, quarters: 2, settings, bytesPerPage: 3000, maxDocBytes: 100_000,
      core: [results, transcript],
      clients: [{ tenant: 't1', stocks: 2, prompt: { ...results, id: 'chk', version: 1, maxOutputTokens: 3000 } }],
      scenario,
      stored: { RESULTS: 7, TRANSCRIPT: 2 },
      cached: { 'results_summary@3': 2, 'chk@1': 1 },
    });
    const row = (item: string) => p.rows.find((r) => r.item === item)!;
    expect([row('results_summary@3').calls, row('results_summary@3').cached]).toEqual([5, 2]); // max(3 × 2, 7 stored) − 2 cached
    expect([row('transcript_analysis@1').calls, row('transcript_analysis@1').cached]).toEqual([6, 0]);
    expect([row('t1 chk@1').calls, row('t1 chk@1').cached]).toEqual([3, 1]); // 2 stocks × 2 quarters − 1
    expect(row('scenario_writer@1').calls).toBe(3);
    const perResults = worstCaseInr(settings, 'claude-sonnet-5-5', 100_000 + Buffer.byteLength(results.system + results.user), 4000);
    expect(row('results_summary@3').worstInr).toBeCloseTo(5 * perResults, 6);
    expect(p.calls).toBe(5 + 6 + 3 + 3);
    expect(p.worstInr).toBeCloseTo(p.rows.reduce((s, r) => s + r.worstInr, 0), 6);
    expect(p.analyseWorstInr).toBeCloseTo(p.worstInr - row('scenario_writer@1').worstInr, 6); // budget_inr_backfill covers analyse only
  });

  it('says how a billing error stops the run', () => {
    expect(BILLING_STOP).toMatch(/STOPPED.*no retry/);
  });
});
