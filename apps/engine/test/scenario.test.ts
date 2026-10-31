import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDigestSettings, loadLlmSettings } from '../src/config/settings.ts';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml, widthProblems } from '../src/digest/email.ts';
import {
  MemoryScenarioRepo, priceTargetHits, runScenarios, SCENARIO_DISCLAIMER, scenarioSchema, scenarioTargets, signalKey, withScenarios, writeScenario,
  type ScenarioOutput,
} from '../src/digest/scenario.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt, loadPromptRegistry, parsePrompt } from '../src/llm/prompt.ts';
import { LlmBudgetError, LlmFatalError } from '../src/llm/types.ts';

const NOW = new Date('2026-10-26T02:00:00Z'); // 07:30 IST
const DAY = 86_400_000;
const PDF = 'https://nsearchives.nseindia.com/corporate/X_26102026_Transcript.pdf';
const settings = loadLlmSettings();
const prompt = loadPrompt('scenario_writer');
const footer: DigestFooter = { discovered: 1, analysed: 1, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 0, capInr: 200, staleDays: 100, staleStocks: [], backlog: 0, skippedPrompts: [] };

const row = (id: number, symbol: string, severity: number, days = 0, over: Partial<SignalRow> = {}): SignalRow => ({
  id, stock: { symbol, name: `${symbol} Ltd` }, ruleId: 'guidance_up', kind: 'qual', severity, text: `positive: ${symbol} guides growth up`, link: PDF, page: 4,
  quote: 'We expect loan growth to pick up in the second half of the year', detectedAt: new Date(NOW.getTime() - days * DAY), ...over,
});
const out = (ids: number[], over: Partial<ScenarioOutput> = {}): ScenarioOutput => ({
  bull: [{ text: 'Loan growth picks up in H2 as management guided, and NIM recovers from the bottom it called.', signal_ids: [ids[0]!] }],
  base: [{ text: 'Growth holds near the system rate while the leadership change settles in.', signal_ids: ids }],
  bear: [{ text: 'The repo hike lifts balance-transfer attrition and AUM growth slows.', signal_ids: [ids.at(-1)!] }],
  what_to_check: ['Q3 FY27 NIM versus the "bottomed" comment', 'Disbursement trend in the Q3 update'],
  disclaimer: SCENARIO_DISCLAIMER,
  ...over,
});

// 5 sample stocks (fixtures): the shapes of the live sample (4 BFSI from ce_b27, HINDUNILVR from ce_b09)
const SAMPLE: SignalRow[] = [
  row(2, 'BAJAJHFL', 3, 0, { ruleId: 'tone_shift' }), row(3, 'BAJAJHFL', 2), row(4, 'BAJAJHFL', 3, 0, { ruleId: 'demand_inflection' }),
  row(5, 'HDFCBANK', 4), row(6, 'HDFCBANK', 5, 0, { ruleId: 'mgmt_change' }), row(7, 'HDFCBANK', 3, 0, { ruleId: 'demand_inflection' }),
  row(1, 'SBFC', 2, 0, { ruleId: 'mgmt_change' }),
  row(8, 'SHRIRAMFIN', 1, 0, { ruleId: 'mgmt_change' }),
  row(13, 'HINDUNILVR', 3, 1.9, { ruleId: 'demand_inflection' }), row(14, 'HINDUNILVR', 2, 1.9),
  row(20, 'OLD', 5, 9), // outside the window
];

describe('scenario_writer prompt file (spec §4, B-15)', () => {
  it('is a digest-stage prompt: in prompts/core, never run by the analyse stage', () => {
    const reg = loadPromptRegistry();
    expect(reg.skipped).toEqual([]);
    expect(reg.digest.map((p) => p.id)).toEqual(['scenario_writer']);
    expect(reg.prompts.map((p) => p.id)).not.toContain('scenario_writer');
    expect(prompt).toMatchObject({ stage: 'digest', appliesTo: [], modelTier: 'analysis' });
  });

  it('a digest prompt takes only the digest inputs; an analyse prompt still needs applies_to', () => {
    const base = 'id: x\nversion: 1\nmodel_tier: analysis\nsystem: s\noutput_schema: { type: object }\n';
    expect(() => parsePrompt(`${base}user: "{{signals | json}}"\n`)).toThrow(/applies_to is required/);
    expect(() => parsePrompt(`${base}stage: digest\napplies_to: [RESULTS]\nuser: u\n`)).toThrow(/not used by a digest-stage prompt/);
    const dir = mkdtempSync(join(tmpdir(), 'ce-prompts-'));
    writeFileSync(join(dir, 'x.yaml'), `${base}stage: digest\nuser: "{{doc.text}}"\n`);
    expect(loadPromptRegistry(dir).skipped[0]).toMatch(/unknown input\(s\) \{\{doc\.text\}\}; known: stock\.name, stock\.nse_symbol, signals/);
  });
});

describe('scenario output: D9 regex and schema (B-15 done_when)', () => {
  const ids = [5, 6, 7];
  const schema = scenarioSchema(ids);

  it('a clean output is valid; Q3 FY27, H2 and a % copied from a signal are not price targets', () => {
    expect(schema.safeParse(out(ids)).success).toBe(true);
    expect(priceTargetHits('Q3 FY27 NIM recovers as the floating book reprices in H2; AUM growth 22-23% at risk')).toEqual([]);
  });

  it.each([
    'Re-rating to a target ₹1,250 if growth returns',
    'Bull case: upside to 1500 on a NIM recovery',
    'Stock could trade at 18x FY28 earnings',
    'A P/E of 22 is justified by growth',
    'Price target unchanged as asset quality holds',
    'Fair value rises with ROA',
    'Downside of 20% if credit costs spike',
    'Rs. 900 is the floor on book value',
    'Book value support near INR 600',
    'We keep a buy rating on the stock',
  ])('fails on "%s"', (text) => {
    expect(priceTargetHits(text).length).toBeGreaterThan(0);
    const bad = out(ids, { bull: [{ text, signal_ids: [5] }] });
    const r = schema.safeParse(bad);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/D9/);
  });

  it('what_to_check is checked too, and holds at most 3 items', () => {
    expect(schema.safeParse(out(ids, { what_to_check: ['Whether the stock reaches target ₹1,250'] })).success).toBe(false);
    expect(schema.safeParse(out(ids, { what_to_check: ['a', 'b', 'c', 'd'] })).success).toBe(false);
  });

  it('1–3 lines per scenario, every line cites ≥ 1 known signal id, the disclaimer is exact', () => {
    expect(schema.safeParse(out(ids, { bull: [] })).success).toBe(false);
    const line = { text: 'Growth returns.', signal_ids: [5] };
    expect(schema.safeParse(out(ids, { base: [line, line, line, line] })).success).toBe(false);
    expect(schema.safeParse(out(ids, { bear: [{ text: 'x', signal_ids: [] }] })).success).toBe(false);
    const unknown = schema.safeParse(out(ids, { bear: [{ text: 'Attrition rises.', signal_ids: [99] }] }));
    expect(JSON.stringify(unknown.error?.issues)).toMatch(/unknown signal id\(s\) 99/);
    expect(schema.safeParse(out(ids, { disclaimer: 'Not advice.' as typeof SCENARIO_DISCLAIMER })).success).toBe(false);
  });

  it('5/5 sample stocks: schema-valid fake outputs, 0 regex hits on the stored lines', async () => {
    const targets = scenarioTargets(SAMPLE, NOW, { cardThreshold: 4, symbols: ['BAJAJHFL', 'HDFCBANK', 'SBFC', 'SHRIRAMFIN', 'HINDUNILVR'] });
    expect(targets.map((t) => t.stock.symbol).sort()).toEqual(['BAJAJHFL', 'HDFCBANK', 'HINDUNILVR', 'SBFC', 'SHRIRAMFIN']);
    const llm: FakeLLMClient = new FakeLLMClient((): ScenarioOutput => out((llm.lastInputs!.signals as { id: number }[]).map((s) => s.id)));
    const r = await runScenarios({ targets, llm, prompt, repo: new MemoryScenarioRepo(), settings, capInr: 30, log: () => {} });
    expect(r.results.map((x) => x.kind)).toEqual(['new', 'new', 'new', 'new', 'new']);
    const lines = r.results.flatMap((x) => [...x.output!.bull, ...x.output!.base, ...x.output!.bear].map((l) => l.text).concat(x.output!.what_to_check));
    expect(lines.flatMap(priceTargetHits)).toEqual([]);
  });
});

describe('scenario cache: (stock, sorted signal ids, prompt@version, model)', () => {
  const sigs = scenarioTargets(SAMPLE, NOW, { cardThreshold: 4, symbols: ['HDFCBANK'] })[0]!;

  it('signal ids are sorted and de-duplicated in the key', () => {
    expect(signalKey([{ id: 7 }, { id: 5 }, { id: 6 }, { id: 5 }])).toBe('5,6,7');
  });

  it('second run = 0 LLM calls; a new signal or a prompt version bump = 1 new call', async () => {
    const repo = new MemoryScenarioRepo();
    const llm = new FakeLLMClient(() => out([5, 6, 7]));
    const run = (p = prompt, t = [sigs]) => runScenarios({ targets: t, llm, prompt: p, repo, settings, capInr: 30, log: () => {} });
    expect((await run()).calls).toBe(1);
    const second = await run();
    expect(second.calls).toBe(0);
    expect(second.reserveInr).toBe(0);
    expect(second.results[0]!.kind).toBe('cached');
    expect(llm.calls).toBe(1);
    await run(prompt, [{ ...sigs, signals: [...sigs.signals, { ...sigs.signals[0]!, id: 9 }] }]);
    expect(llm.calls).toBe(2);
    await run({ ...prompt, version: 2 });
    expect(llm.calls).toBe(3);
    expect(repo.rows.map((x) => `${x.signalIds}@${x.promptVersion}`)).toEqual(['5,6,7@1', '5,6,7,9@1', '5,6,7@2']);
  });

  it('dry run and a worst case over the cap send nothing', async () => {
    const llm = new FakeLLMClient(() => out([5, 6, 7]));
    const dry = await runScenarios({ targets: [sigs], llm, prompt, repo: new MemoryScenarioRepo(), settings, capInr: 30, dryRun: true, log: () => {} });
    expect(dry.reserveInr).toBeGreaterThan(0);
    const over = await runScenarios({ targets: [sigs], llm, prompt, repo: new MemoryScenarioRepo(), settings, capInr: 0.01, log: () => {} });
    expect(over.stopped).toMatch(/no call sent/);
    expect(llm.calls).toBe(0);
  });

  it('an invalid output (a price target twice) fails that stock only; budget stops the rest; billing propagates', async () => {
    const bad = new FakeLLMClient(() => out([5, 6, 7], { bull: [{ text: 'upside to 1500', signal_ids: [5] }] }));
    expect((await writeScenario({ llm: bad, prompt, repo: new MemoryScenarioRepo(), stock: sigs.stock, signals: sigs.signals, log: () => {} })).kind).toBe('failed');
    const broke = { modelFor: () => 'm', completeJson: async () => { throw new LlmBudgetError('LLM budget reached'); } };
    const r = await runScenarios({ targets: [sigs, sigs], llm: broke, prompt, repo: new MemoryScenarioRepo(), settings, capInr: 30, log: () => {} });
    expect(r.stopped).toMatch(/budget reached/);
    expect(r.results.map((x) => x.kind)).toEqual(['not_run', 'not_run']);
    const billing = { modelFor: () => 'm', completeJson: async () => { throw new LlmFatalError('credit balance too low'); } };
    await expect(runScenarios({ targets: [sigs], llm: billing, prompt, repo: new MemoryScenarioRepo(), settings, capInr: 30, log: () => {} })).rejects.toThrow(LlmFatalError);
  });
});

describe('a budget stop still serves cached scenarios (session 28)', () => {
  const sigs = scenarioTargets(SAMPLE, NOW, { cardThreshold: 4, symbols: ['HDFCBANK'] })[0]!;
  const fresh = { ...sigs, signals: [...sigs.signals, { ...sigs.signals[0]!, id: 9 }] }; // another signal set: not cached

  it('a stop on one call: the stocks after it still get their cached output, 0 calls', async () => {
    const repo = new MemoryScenarioRepo();
    await runScenarios({ targets: [sigs], llm: new FakeLLMClient(() => out([5, 6, 7])), prompt, repo, settings, capInr: 30, log: () => {} });
    const broke = { modelFor: () => 'claude-sonnet-5-5', completeJson: async () => { throw new LlmBudgetError('LLM budget reached'); } };
    const r = await runScenarios({ targets: [fresh, sigs], llm: broke, prompt, repo, settings, capInr: 30, log: () => {} });
    expect(r.stopped).toMatch(/budget reached/);
    expect([r.results.map((x) => x.kind), r.calls]).toEqual([['not_run', 'cached'], 0]);
  });

  it('a worst case over the cap: no call sent, cached ones still served', async () => {
    const repo = new MemoryScenarioRepo();
    const llm = new FakeLLMClient(() => out([5, 6, 7]));
    await runScenarios({ targets: [sigs], llm, prompt, repo, settings, capInr: 30, log: () => {} });
    const r = await runScenarios({ targets: [sigs, fresh], llm, prompt, repo, settings, capInr: 0.01, log: () => {} });
    expect(r.stopped).toMatch(/no call sent/);
    expect([r.results.map((x) => x.kind), llm.calls]).toEqual([['cached', 'not_run'], 1]);
  });
});

describe('digest card with a scenario (spec §6)', () => {
  it('bull/base/bear table citing the card signal numbers, what to check next, disclaimer; DigestJSON valid; 600 px', async () => {
    const d = buildDigest({ forDate: '2026-10-26', now: NOW, signals: SAMPLE, footer, ...loadDigestSettings() });
    expect(d.cards.map((c) => c.stock.symbol)).toEqual(['HDFCBANK', 'BAJAJHFL']); // HINDUNILVR 4.3 < the D110 bar 5
    const withS = withScenarios(d, new Map([['HDFCBANK', out([6, 5, 7])]]));
    const card = withS.cards[0]!;
    expect(card.scenarios!.bull[0]!.signalIds).toEqual([6]);
    expect(card.whatToCheck).toHaveLength(2);
    const html = await renderEmailHtml(withS);
    expect(html.match(/data-scenario="/g)).toHaveLength(3);
    expect(html).toContain('(signal 1)'); // id 6 = the card's first signal (severity 5)
    expect(html).toContain('(signals 1, 2, 3)');
    expect(html).toContain('What to check next');
    expect(html).toContain('Scenarios: not generated'); // the other two cards
    expect(widthProblems(html)).toEqual([]);
  });

  it('S43: the analyst sees only card signal numbers, no #id; a line citing nothing on the card has no suffix; ops keeps #id', async () => {
    const d = buildDigest({ forDate: '2026-10-26', now: NOW, signals: SAMPLE, footer, ...loadDigestSettings() });
    const base = withScenarios(d, new Map([['HDFCBANK', out([6, 5, 7])]]));
    const line = (text: string, signalIds: number[]) => ({ text, signalIds });
    const scenarios = { bull: [line('mixed', [6, 9991])], base: [line('off the card', [9991, 9992])], bear: [line('on the card', [5, 7])] };
    const withS = { ...base, cards: base.cards.map((c, i) => (i === 0 ? { ...c, scenarios: { ...c.scenarios!, ...scenarios } } : c)) };
    const analyst = await renderEmailHtml(withS, { audience: 'analyst', stocks: 50 });
    expect(analyst).not.toContain('#999');
    expect(analyst).toMatch(/mixed<span[^>]*> \(signal 1\)</);
    expect(analyst).toMatch(/off the card<span[^>]*><\/span>/);
    expect(analyst).toMatch(/on the card<span[^>]*> \(signals 2, 3\)</);
    const ops = await renderEmailHtml(withS);
    expect(ops).toContain('(signals 1, #9991)');
    expect(ops).toContain('(signals #9991, #9992)');
  });
});
