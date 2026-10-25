import { describe, expect, it } from 'vitest';
import { analyseClient, checkClientOutput, runClientAnalyse } from '../src/analyse/client.ts';
import { MemoryAnalysisRepo, type ResultsSummary } from '../src/analyse/analyse.ts';
import type { SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml } from '../src/digest/email.ts';
import { checklistFigures, renderAnswersMarkdown } from '../src/analyse/client-report.ts';
import { runPromptTest } from '../src/analyse/prompt-test.ts';
import { loadLlmSettings } from '../src/config/settings.ts';
import { loadClientPrompt, parseClientPrompt, TENANT_PROMPTS_DIR } from '../src/llm/client-prompt.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt, loadPrompts } from '../src/llm/prompt.ts';
import { MemorySpendRepo, RunSpendRepo, type SpendRepo } from '../src/llm/spend.ts';
import { runAnalyse } from '../src/stages/analyse.ts';
import { MemoryAnalyseStageRepo } from '../src/stages/memory-analyse-repo.ts';
import { buildTenantDigests } from '../src/tenants/tenants.ts';

// B-27 (spec §8 Two-layer prompts): a client prompt extends a core prompt, answers its tenant's questions with page +
// exact quote (D37/D38), is cached per tenant scope (D16) and can never output core qual_signals.

const CORES = [loadPrompt('results_summary'), loadPrompt('transcript_analysis')];
const YAML = `id: acme_checklist
layer: client
extends: results_summary
version: 2
questions:
  - { id: growth, text: "Growth outlook?" }
  - { id: margin, text: "Margin outlook?", figures: [nii, pat_owners] }
  - { id: asset_quality, text: "Where is asset quality worsening?", figures: [gnpa_pct, nnpa_pct] }
output_sections: [checklist_answers]
system: |
  Answer each question from the document only.
user: |
  {{stock.name}} questions: {{questions}}
  Core analysis: {{core.output | json}}
  {{doc.text}}
`;
const PAGES = [
  'Q2 FY27 results. Net interest income grew 12% year on year to Rs 5,000 crore.',
  'Management expects loan growth of 18 to 20 per cent in FY27, led by retail and SME. Slippages rose in the unsecured personal loan book this quarter.',
];
const GOOD = {
  checklist_answers: [
    { question_id: 'growth', addressed: true, answer: 'Loan growth of 18-20% in FY27.', page: 2, quote: 'Management expects loan growth of 18 to 20 per cent in FY27, led by retail and SME.' },
    { question_id: 'margin', addressed: false, answer: '', page: 0, quote: '' },
    { question_id: 'asset_quality', addressed: true, answer: 'Unsecured personal loans.', page: 2, quote: 'Slippages fell sharply in the unsecured personal loan book this quarter.' },
  ],
};
const OUTPUT: ResultsSummary = { headline: 'h', drivers: [], guidance: 'none', red_flags: [], sector_metrics: [], qual_signals: [] };
const FOOTER: DigestFooter = { discovered: 0, analysed: 0, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 0, capInr: 200, staleDays: 120, staleStocks: [], backlog: 0, skippedPrompts: [] };
const NOW = new Date('2026-10-26T02:00:00Z');

describe('client prompt file (B-27)', () => {
  it('extends a core prompt: applies_to, tier and pages come from it; the output schema is built in code from the questions', () => {
    const c = parseClientPrompt(YAML, CORES);
    expect([c.id, c.version, c.extends, c.prompt.appliesTo, c.prompt.modelTier, c.prompt.maxInputPages]).toEqual(['acme_checklist', 2, 'results_summary', ['RESULTS'], 'analysis', 40]);
    expect(c.questions.map((q) => q.id)).toEqual(['growth', 'margin', 'asset_quality']);
    expect(JSON.stringify(c.prompt.outputSchema)).toContain('"enum":["growth","margin","asset_quality"]');
    expect(JSON.stringify(c.prompt.outputSchema)).not.toContain('qual_signals');
  });

  it('rejects a client prompt that tries to output core qual_signals (section or own schema), and other bad files', () => {
    expect(() => parseClientPrompt(YAML.replace('[checklist_answers]', '[checklist_answers, qual_signals]'), CORES)).toThrow(/qual_signals is core-only/);
    expect(() => parseClientPrompt(`${YAML}output_schema:\n  type: object\n  properties:\n    qual_signals: { type: array }\n`, CORES)).toThrow(/qual_signals is core-only/);
    expect(() => parseClientPrompt(YAML.replace('layer: client', 'layer: core'), CORES)).toThrow(/layer/);
    expect(() => parseClientPrompt(YAML.replace('extends: results_summary', 'extends: nope'), CORES)).toThrow(/extends "nope"/);
    expect(() => parseClientPrompt(YAML.replace('[nii, pat_owners]', '[nii, ebit_magic]'), CORES)).toThrow(/questions\[1\]\.figures\[1\]/);
    expect(() => parseClientPrompt(YAML.replace('{{questions}}', '{{metrics.prev}}'), CORES)).toThrow(/unknown input/);
  });

  it('rejects model output that carries qual_signals: the analysis fails, nothing is cached', async () => {
    const c = parseClientPrompt(YAML, CORES);
    const repo = new MemoryAnalysisRepo();
    const llm = new FakeLLMClient([{ ...GOOD, qual_signals: [] }, { ...GOOD, qual_signals: [] }]);
    const r = await analyseClient({ llm, client: c, tenantId: 'acme', repo, doc: { id: 1, sha256: 'a'.repeat(64) }, stock: { name: 'Bank', nseSymbol: 'BANK' }, textByPage: PAGES, coreOutput: null, log: () => {} });
    expect(r.kind).toBe('failed');
    expect(repo.rows).toHaveLength(0);
  });

  it('answers are checked by the D37/D38 matcher: a failed quote becomes "not addressed (quote failed)" and is counted', () => {
    const c = parseClientPrompt(YAML, CORES);
    const r = checkClientOutput(c, GOOD, PAGES);
    expect(r.answers.map((a) => [a.questionId, a.status, a.page])).toEqual([['growth', 'answered', 2], ['margin', 'not_addressed', null], ['asset_quality', 'quote_failed', null]]);
    expect(r.answers[2]!.answer).toBeNull(); // the model's words for a failed quote never reach a card
    expect(r.counts).toEqual({ answered: 1, notAddressed: 1, quoteFailed: 1 });
    // A question the model left out is "not addressed".
    expect(checkClientOutput(c, { checklist_answers: [] }, PAGES).counts).toEqual({ answered: 0, notAddressed: 3, quoteFailed: 0 });
  });

  it('cached per (sha, client prompt@version, model, tenant scope), layer client; the core cache is untouched (D16)', async () => {
    const c = parseClientPrompt(YAML, CORES);
    const repo = new MemoryAnalysisRepo();
    const llm = new FakeLLMClient(() => GOOD);
    const args = { llm, client: c, repo, doc: { id: 1, sha256: 'a'.repeat(64) }, stock: { name: 'Bank', nseSymbol: 'BANK' }, textByPage: PAGES, coreOutput: OUTPUT, log: () => {} };
    expect((await analyseClient({ ...args, tenantId: 'acme' })).kind).toBe('new');
    expect((await analyseClient({ ...args, tenantId: 'acme' })).kind).toBe('cached');
    expect((await analyseClient({ ...args, tenantId: 'other' })).kind).toBe('new');
    expect(llm.calls).toBe(2);
    expect(repo.rows.map((r) => [r.promptId, r.promptVersion, r.scope, r.layer])).toEqual([['acme_checklist', 2, 'acme', 'client'], ['acme_checklist', 2, 'other', 'client']]);
    expect((llm.lastInputs as { core: { output: unknown } }).core.output).toEqual(OUTPUT); // receives the core output
  });

  it("adds checklist answers to its tenant's cards only (done_when a)", async () => {
    // Both tenants follow stock 1 (BANK); only acme has the client prompt.
    const c = parseClientPrompt(YAML, CORES);
    const stage = new MemoryAnalyseStageRepo();
    stage.add({ stockId: 1, sha256: 'b'.repeat(64), docType: 'RESULTS', stock: { name: 'Bank', nseSymbol: 'BANK' }, pages: PAGES });
    const analyses = new MemoryAnalysisRepo();
    const llm = new FakeLLMClient((p) => (p.id === 'results_summary' ? OUTPUT : GOOD));
    await runAnalyse({ prompts: [CORES[0]!], llm, repo: stage, analyses, log: () => {} });
    const tenants = [{ id: 'acme', stockIds: [1], clients: [c] }, { id: 'milind', stockIds: [1], clients: [] }];
    const r = await runClientAnalyse({ tenants, cores: CORES, llm, repo: stage, analyses, log: () => {} });
    expect(r.byTenant).toEqual({ acme: { new: 1, cached: 0, failed: 0 }, milind: { new: 0, cached: 0, failed: 0 } });
    expect(analyses.rows.filter((x) => x.scope === 'core')).toHaveLength(1);

    const signal: SignalRow = { stock: { symbol: 'BANK', name: 'Bank' }, ruleId: 'nii_shift', kind: 'quant', severity: 5, text: 'NII up', link: 'https://x/r.pdf', page: null, quote: null, detectedAt: NOW };
    const section = { promptId: c.id, version: c.version, docLabel: 'BANK RESULTS filed 2026-10-24', link: 'https://x/r.pdf', ...checkClientOutput(c, GOOD, PAGES), figures: [] };
    const out = buildTenantDigests({
      tenants: tenants.map(({ id, stockIds }) => ({ id, stockIds })), stocks: [{ id: 1, isin: 'INE000001', nseSymbol: 'BANK', bseCode: '500001' }],
      forDate: '2026-10-26', now: NOW, signals: [signal], footer: FOOTER, maxCards: 20, cardThreshold: 0,
      client: new Map([['acme', new Map([['BANK', [section]]])]]),
    });
    const card = (id: string) => out.find((x) => x.tenantId === id)!.digest.cards[0]!;
    expect(card('acme').client![0]!.answers.map((a) => a.status)).toEqual(['answered', 'not_addressed', 'quote_failed']);
    expect(card('milind').client).toBeUndefined();
    expect(card('acme').signals).toEqual(card('milind').signals); // core signals are the same for both
    const html = await renderEmailHtml(out[0]!.digest);
    expect(html).toContain('Growth outlook?');
    expect(html).toContain('not addressed (quote failed)');
  });
});

describe('prompt test output (B-27)', () => {
  it('figures beside a question: latest XBRL quarter and the year-ago quarter, never an LLM number', () => {
    const m = (end: string, name: string, value: number) => ({ periodEnd: new Date(`${end}T00:00:00Z`), metricName: name, value });
    const rows = [m('2026-09-30', 'nii', 52_000_000_000), m('2025-09-30', 'nii', 47_000_000_000), m('2026-09-30', 'gnpa_pct', 0.0185), m('2026-06-30', 'nii', 50_000_000_000)];
    expect(checklistFigures(rows, ['nii', 'gnpa_pct', 'pat_owners'], new Date('2026-10-24T10:00:00Z'))).toEqual([
      { metric: 'nii', latest: '₹5,200.00 cr', yearAgo: '₹4,700.00 cr', periodEnd: '2026-09-30', yearAgoEnd: '2025-09-30' },
      { metric: 'gnpa_pct', latest: '1.85 %', yearAgo: 'not stored', periodEnd: '2026-09-30', yearAgoEnd: '2025-09-30' },
      { metric: 'pat_owners', latest: 'not stored', yearAgo: 'not stored', periodEnd: '2026-09-30', yearAgoEnd: '2025-09-30' },
    ]);
  });

  it('writes one table per filing with every question and an empty "Milind: right / wrong / missing" column', () => {
    const c = parseClientPrompt(YAML, CORES);
    const md = renderAnswersMarkdown([{ docLabel: 'BANK RESULTS filed 2026-10-24', link: 'https://x/r.pdf', promptId: c.id, version: c.version, ...checkClientOutput(c, GOOD, PAGES), figures: [] }]);
    expect(md).toContain('| # | Question | Answer | Page | Quote | XBRL figures | Milind: right / wrong / missing |');
    expect(md.match(/^\| [123] \|/gm)).toHaveLength(3);
    expect(md).toContain('not addressed (quote failed)');
    expect(md).toContain('answered 1 · not addressed 1 · quote failed 1');
  });

  it('prompt test: prints the worst-case reservation first and sends nothing over the cap; within it, caches per tenant only', async () => {
    const c = parseClientPrompt(YAML, CORES);
    const settings = loadLlmSettings();
    const doc = { id: 7, stockId: 1, sha256: 'c'.repeat(64), docType: 'RESULTS' as const, url: 'https://x/r.pdf', filedAt: new Date('2026-10-24T10:00:00Z'), stock: { name: 'Bank', nseSymbol: 'BANK', symbol: 'BANK' } };
    const repo = { textByPage: async () => PAGES, metrics: async () => [{ periodEnd: new Date('2026-09-30T00:00:00Z'), metricName: 'nii', value: 5e10 }] };
    const analyses = new MemoryAnalysisRepo();
    const llm = new FakeLLMClient(() => GOOD);
    const args = { client: c, cores: CORES, tenantId: 'acme', docs: [doc], repo, llm, analyses, settings, log: () => {} };
    const over = await runPromptTest({ ...args, capInr: 0.01 });
    expect([over.stopped, over.calls, llm.calls]).toEqual([true, 0, 0]);
    expect(over.reserveInr).toBeGreaterThan(0.01);
    const r = await runPromptTest({ ...args, capInr: 100 });
    if (r.stopped) throw new Error('stopped');
    expect([r.calls, r.sections[0]!.counts, r.coreMissing]).toEqual([1, { answered: 1, notAddressed: 1, quoteFailed: 1 }, ['BANK RESULTS filed 2026-10-24 (#7)']]);
    expect(r.sections[0]!.figures.filter((f) => f.questionId === 'margin').map((f) => [f.metric, f.latest])).toEqual([['nii', '₹5,000.00 cr'], ['pat_owners', 'not stored']]);
    expect(analyses.rows.map((x) => [x.scope, x.layer])).toEqual([['acme', 'client']]);
  });

  it('a per-run budget counts only this run’s spend, and still records the day’s spend', async () => {
    const day = new MemorySpendRepo();
    await day.addInr('2026-10-25', 150);
    const run: SpendRepo = new RunSpendRepo(day);
    expect(await run.spentInr('2026-10-25')).toBe(0);
    await run.addInr('2026-10-25', 12.5);
    expect(await run.spentInr('2026-10-25')).toBe(12.5);
    expect(await day.spentInr('2026-10-25')).toBe(162.5);
  });
});

describe('shipped BFSI checklist prompts (analyst-bfsi-01)', () => {
  it('both load against the core prompts: the 6 questions, results adds the NBFC Stage 3 display facts', () => {
    const cores = loadPrompts();
    const results = loadClientPrompt(`${TENANT_PROMPTS_DIR}/analyst-bfsi-01/prompts/bfsi_checklist_results.yaml`, cores);
    const transcript = loadClientPrompt(`${TENANT_PROMPTS_DIR}/analyst-bfsi-01/prompts/bfsi_checklist_transcript.yaml`, cores);
    const ids = ['growth_outlook', 'margin_outlook', 'new_initiatives', 'asset_quality_worsening', 'management_strategy', 'market_share'];
    for (const c of [results, transcript]) expect(c.questions.map((q) => q.id)).toEqual(ids);
    expect([results.extends, transcript.extends]).toEqual(['results_summary', 'transcript_analysis']);
    expect(results.sections).toEqual(['checklist_answers', 'display_facts']);
    expect(transcript.sections).toEqual(['checklist_answers']);
    expect(results.questions.find((q) => q.id === 'asset_quality_worsening')!.figures).toEqual(['gnpa_pct', 'nnpa_pct', 'solvency_ratio', 'persistency_13m']);
  });
});
