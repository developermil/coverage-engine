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

  it('with extracted docs: one call per analysable sha256 at its real input size; client docs one per stock-quarter (D66/D67)', () => {
    const at = (d: string) => new Date(`${d}T10:00:00+05:30`);
    const pageBytes = [1000, 2000, 500];
    const docs = [
      { id: 1, sha256: 'a', docType: 'RESULTS' as const, stockId: 1, filedAt: at('2026-07-20'), pages: 3, pageBytes },
      { id: 2, sha256: 'a', docType: 'RESULTS' as const, stockId: 1, filedAt: at('2026-07-20'), pages: 3, pageBytes }, // D21 copy
      { id: 3, sha256: 'b', docType: 'RESULTS' as const, stockId: 1, filedAt: at('2026-07-21'), pages: 1, pageBytes: [300] }, // same quarter, fewer pages
      { id: 4, sha256: 'c', docType: 'RESULTS' as const, stockId: 2, filedAt: at('2026-07-22'), pages: 1, pageBytes: [400] },
      { id: 5, sha256: 'd', docType: 'RESULTS' as const, stockId: 3, filedAt: at('2026-07-22'), pages: 1, pageBytes: [400] }, // not the tenant's
    ];
    const chk = { ...results, id: 'chk', version: 1, maxInputPages: 2, maxOutputTokens: 3000 };
    const p = planBackfillLlm({
      stocks: 50, quarters: 2, settings, bytesPerPage: 3000, maxDocBytes: 140_000,
      core: [results, transcript],
      clients: [{ tenant: 't1', stocks: 2, prompt: chk, corePrompt: results, stockIds: [1, 2], sourceDocs: ['RESULTS'] }],
      scenario: null, stored: { RESULTS: 5 }, cached: {},
      docs, cachedKeys: new Set(['c|results_summary@3']),
    });
    const row = (item: string) => p.rows.find((r) => r.item === item)!;
    const docBytes = (b: number[]) => b.reduce((s, x, i) => s + x + Buffer.byteLength(`[page ${i + 1}]\n`), 0) + 2 * (b.length - 1);
    const cost = (prompt: typeof results, bytes: number) =>
      worstCaseInr(settings, settings.models[prompt.modelTier], bytes + Buffer.byteLength(prompt.system + prompt.user), prompt.maxOutputTokens!);
    expect([row('results_summary@3').calls, row('results_summary@3').cached]).toEqual([3, 1]); // a, b, d (c cached; a's copy shared)
    expect(row('results_summary@3').worstInr).toBeCloseTo(cost(results, docBytes(pageBytes)) + cost(results, docBytes([300])) + cost(results, docBytes([400])), 6);
    expect(row('transcript_analysis@1').calls).toBe(0); // no transcript extracted: real docs, not the 50 × 2 projection
    // tenant stocks 1 and 2, one doc per stock-quarter (most pages: a), first 2 pages + the core output
    expect(row('t1 chk@1').calls).toBe(2);
    const coreOut = results.maxOutputTokens! * 4;
    expect(row('t1 chk@1').worstInr).toBeCloseTo(cost(chk, docBytes([1000, 2000]) + coreOut) + cost(chk, docBytes([400]) + coreOut), 6);
  });

  it('says how a billing error stops the run', () => {
    expect(BILLING_STOP).toMatch(/STOPPED.*no retry/);
  });
});
