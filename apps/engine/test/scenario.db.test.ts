import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadLlmSettings } from '../src/config/settings.ts';
import { loadDigestData } from '../src/digest/prisma-repo.ts';
import { PrismaScenarioRepo } from '../src/digest/prisma-scenario-repo.ts';
import { runScenarios, SCENARIO_DISCLAIMER, scenarioTargets, type ScenarioOutput } from '../src/digest/scenario.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt } from '../src/llm/prompt.ts';

// `pnpm test:db` only (B-15): the scenario cache in Postgres; a second run makes 0 LLM calls.
let db: PrismaClient;
const NOW = new Date('2026-10-26T12:00:00Z');

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, signal, scenario RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('scenario cache in Postgres (B-15)', () => {
  it('stored signals → one call per stock; run 2 = 0 calls; a new signal = 1 call for that stock only', async () => {
    const ids: Record<string, number[]> = {};
    for (const [i, sym] of ['HDFCBANK', 'BAJAJHFL'].entries()) {
      const stock = await db.stock.create({ data: { isin: `INE00000000${i}`, name: `${sym} Ltd`, nseSymbol: sym } });
      for (const sev of [5, 3]) {
        const s = await db.signal.create({ data: { stockId: stock.id, ruleId: 'guidance_up', kind: 'qual', severity: sev, score: sev, payload: { text: `${sym} guides up` }, evidence: { url: 'https://x/y.pdf', page: 3, quote: 'q' }, detectedAt: new Date(NOW.getTime() - 3_600_000) } });
        (ids[sym] ??= []).push(s.id);
      }
    }
    const llm: FakeLLMClient = new FakeLLMClient((): ScenarioOutput => {
      const sent = (llm.lastInputs!.signals as { id: number }[]).map((s) => s.id);
      const line = [{ text: 'Guidance holds.', signal_ids: sent }];
      return { bull: line, base: line, bear: line, what_to_check: ['Q3 margin'], disclaimer: SCENARIO_DISCLAIMER };
    });
    const repo = new PrismaScenarioRepo(db);
    const run = async () => {
      const { signals } = await loadDigestData(db, { forDate: '2026-10-26', now: NOW, capInr: 200, skippedPrompts: [], staleDays: 100, analysedDocTypes: ['RESULTS', 'TRANSCRIPT', 'INVESTOR_PPT'] });
      const targets = scenarioTargets(signals, NOW, { cardThreshold: 4 });
      return runScenarios({ targets, llm, prompt: loadPrompt('scenario_writer'), repo, settings: loadLlmSettings(), capInr: 30, log: () => {} });
    };
    expect((await run()).calls).toBe(2);
    const second = await run();
    expect(second.calls).toBe(0);
    expect(second.results.map((r) => r.kind)).toEqual(['cached', 'cached']);
    const stock = await db.stock.findFirstOrThrow({ where: { nseSymbol: 'BAJAJHFL' } });
    await db.signal.create({ data: { stockId: stock.id, ruleId: 'tone_shift', kind: 'qual', severity: 2, score: 2, payload: { text: 'tone' }, detectedAt: NOW } });
    const third = await run();
    expect(third.calls).toBe(1);
    expect(third.results.map((r) => `${r.symbol}:${r.kind}`)).toEqual(['BAJAJHFL:new', 'HDFCBANK:cached']); // BAJAJHFL now scores higher
    const rows = await db.scenario.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((r) => `${r.stock} ${r.signalIds} ${r.promptId}@${r.promptVersion} ${r.model}`)).toEqual([
      `BAJAJHFL ${ids.BAJAJHFL!.join(',')} scenario_writer@1 claude-sonnet-5-5`, // tie at 8: by symbol
      `HDFCBANK ${ids.HDFCBANK!.join(',')} scenario_writer@1 claude-sonnet-5-5`,
      `BAJAJHFL ${[...ids.BAJAJHFL!, 5].join(',')} scenario_writer@1 claude-sonnet-5-5`,
    ]);
  });
});
