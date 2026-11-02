import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryAnalysisRepo } from '../src/analyse/analyse.ts';
import { draftLabel, mergeDraft, type EvalDoc, type EvalLabel, EvalLabelSchema, type EvalRepo, labelSheet, loadEvalLabels, matchSignals, pickFilings, quarterOf, runEval } from '../src/eval/eval.ts';
import { loadLlmSettings } from '../src/config/settings.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt } from '../src/llm/prompt.ts';
import type { QualSignal } from '../src/signals/qual.ts';

const sha = (c: string) => c.repeat(64);
const PROMPTS = [loadPrompt('results_summary'), loadPrompt('transcript_analysis')];
const SETTINGS = loadLlmSettings();

const PAGES_A = [
  'Capex of Rs 500 crore is planned for new branches in FY27.',
  'Net interest income grew 12% year on year.',
  'We now expect loan growth of 18-20% for FY27, up from 15%.',
];
const PAGES_B = ['Rural demand has clearly turned the corner this quarter, with disbursements up 9%.'];

const sig = (type: QualSignal['type'], direction: QualSignal['direction'], page: number, quote: string): QualSignal => ({ type, direction, severity: 3, summary: type, evidence_page: page, evidence_quote: quote });

const LABEL_A: EvalLabel = {
  stock: 'ABCBANK', doc_sha256: sha('a'), doc_type: 'RESULTS', quarter: '2026-09-30',
  expected_signals: [
    { type: 'guidance_up', polarity: 'positive', page: 2, quote: 'loan growth of 18-20% for FY27' },
    { type: 'tone_shift', polarity: 'negative', page: 3, quote: 'up from 15%' },
  ],
  expected_metrics: { pat: 100, nii: 200 },
  labelled_by: 'milind', labelled_at: '2026-10-27',
};
const LABEL_B: EvalLabel = {
  stock: 'XYZFIN', doc_sha256: sha('b'), doc_type: 'TRANSCRIPT', quarter: '2026-09-30',
  expected_signals: [{ type: 'demand_inflection', polarity: 'positive', page: 1, quote: 'Rural demand has clearly turned the corner' }],
  expected_metrics: {},
  labelled_by: 'milind', labelled_at: '2026-10-27',
};
const LABEL_C: EvalLabel = { ...LABEL_A, stock: 'GONE', doc_sha256: sha('c'), expected_metrics: {} };

const RESULTS_OUT = {
  headline: 'h', drivers: [], guidance: 'g', red_flags: [], sector_metrics: [],
  qual_signals: [
    sig('guidance_up', 'positive', 3, 'We now expect loan growth of 18-20% for FY27, up from 15%.'), // page ±1 of 2 → match, quote found
    sig('tone_shift', 'positive', 3, 'Management sounded far more cautious than last quarter.'), // polarity differs; invented quote
    sig('capex_cycle', 'positive', 1, 'Capex of Rs 500 crore is planned for new branches in FY27.'), // not expected; quote found
  ],
};
const TRANSCRIPT_OUT = {
  tone: 'better', guidance: 'g', key_points: [], analyst_concerns: [], sector_metrics: [],
  qual_signals: [sig('demand_inflection', 'positive', 1, 'Rural demand has clearly turned the corner this quarter')],
};

const DOCS: Record<string, EvalDoc> = {
  [sha('a')]: { id: 1, docType: 'RESULTS', stock: { name: 'ABC Bank', nseSymbol: 'ABCBANK' }, textByPage: PAGES_A, prevMetrics: {} },
  [sha('b')]: { id: 2, docType: 'TRANSCRIPT', stock: { name: 'XYZ Finance', nseSymbol: 'XYZFIN' }, textByPage: PAGES_B, prevMetrics: {} },
};
const repo: EvalRepo = {
  doc: async (s) => DOCS[s] ?? null,
  metric: async (symbol, _period, name) => (symbol === 'ABCBANK' ? ({ pat: 100.4, nii: 210 } as Record<string, number>)[name] ?? null : null),
};
const fake = () => new FakeLLMClient((p) => (p.id === 'results_summary' ? RESULTS_OUT : TRANSCRIPT_OUT));

describe('eval labels (B-25)', () => {
  it('validates the YAML shape and loads one file per filing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-'));
    writeFileSync(join(dir, 'a.yaml'), `stock: ABCBANK\ndoc_sha256: ${sha('a')}\ndoc_type: RESULTS\nquarter: 2026-09-30\nexpected_signals:\n  - { type: guidance_up, polarity: positive, page: 2, quote: loan growth }\nexpected_metrics: { pat: 100 }\nlabelled_by: milind\nlabelled_at: 2026-10-27\n`);
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    const { labels, errors } = loadEvalLabels(dir);
    expect(errors).toEqual([]);
    expect(labels.map((l) => [l.file, l.label.expected_signals.length, l.label.expected_metrics.pat])).toEqual([['a.yaml', 1, 100]]);
    expect(EvalLabelSchema.safeParse({ ...LABEL_A, quarter: '2026-09-29' }).success).toBe(false);
    expect(EvalLabelSchema.safeParse({ ...LABEL_A, expected_metrics: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 } }).success).toBe(false);
  });

  it('a predicted signal matches an expected one on type, polarity and page ±1, one to one', () => {
    const exp = [{ type: 'guidance_up', polarity: 'positive', page: 5, quote: 'q' }] as EvalLabel['expected_signals'];
    expect(matchSignals(exp, [sig('guidance_up', 'positive', 6, 'q'), sig('guidance_up', 'positive', 4, 'q')])).toBe(1);
    expect(matchSignals(exp, [sig('guidance_up', 'positive', 7, 'q')])).toBe(0);
    expect(matchSignals(exp, [sig('guidance_up', 'negative', 5, 'q')])).toBe(0);
  });
});

describe('ce eval (B-25)', () => {
  it('scores recall, precision, evidence match and metrics; a missing doc is listed, not scored as 0', async () => {
    const llm = fake();
    const analyses = new MemoryAnalysisRepo();
    const r = await runEval({ labels: [LABEL_A, LABEL_B, LABEL_C], repo, llm, prompts: PROMPTS, analyses, settings: SETTINGS, log: () => {} });
    expect(r.missing).toEqual([`GONE ${sha('c').slice(0, 12)} (RESULTS): document not stored`]);
    expect([r.scored, r.expected, r.predicted, r.matched, r.evidenceOk]).toEqual([2, 3, 4, 2, 3]);
    expect([r.recall, r.precision, r.evidenceMatch]).toEqual([2 / 3, 0.5, 0.75]);
    expect([r.metricsExpected, r.metricsOk]).toEqual([2, 1]);
    expect([r.calls, r.newInr]).toEqual([2, 1]);
    // cache hit: the same (sha, prompt@version, model) costs nothing on the second run
    const again = await runEval({ labels: [LABEL_A, LABEL_B, LABEL_C], repo, llm, prompts: PROMPTS, analyses, settings: SETTINGS, log: () => {} });
    expect([again.calls, again.newInr, again.matched, again.cached]).toEqual([0, 0, 2, 2]);
    expect(llm.calls).toBe(2);
  });

  it('drops a table-row / numbers prediction before scoring, as the signals stage does (D101 R1)', async () => {
    const table = sig('demand_inflection', 'positive', 1, 'Overseas Advances 888 3,517 6,142 8,106 18,095');
    const llm = new FakeLLMClient((p) => (p.id === 'results_summary' ? { ...RESULTS_OUT, qual_signals: [...RESULTS_OUT.qual_signals, table] } : TRANSCRIPT_OUT));
    const r = await runEval({ labels: [LABEL_A, LABEL_B], repo, llm, prompts: PROMPTS, analyses: new MemoryAnalysisRepo(), settings: SETTINGS, log: () => {} });
    expect([r.tableRows, r.predicted, r.matched, r.evidenceOk]).toEqual([1, 4, 2, 3]);
  });

  it('D118: counts what each label rule removes (labelled true / false); a skipped rule removes nothing', async () => {
    // a question that the D77 match pairs with the labelled tone_shift (true), and one with no label (false)
    const asked = sig('tone_shift', 'negative', 3, 'is the slowdown in loan growth worse than in the last quarter?');
    const ask = sig('capex_cycle', 'positive', 1, 'so will you spend more on branches next year?');
    const llm = new FakeLLMClient((p) => (p.id === 'results_summary' ? { ...RESULTS_OUT, qual_signals: [...RESULTS_OUT.qual_signals, asked, ask] } : TRANSCRIPT_OUT));
    const analyses = new MemoryAnalysisRepo();
    const on = await runEval({ labels: [LABEL_A, LABEL_B], repo, llm, prompts: PROMPTS, analyses, settings: SETTINGS, log: () => {} });
    expect(on.ruleHits).toEqual({ 'R-Q': { true: 1, false: 1 } });
    expect([on.predicted, on.matched]).toEqual([4, 2]);
    const off = await runEval({ labels: [LABEL_A, LABEL_B], repo, llm, prompts: PROMPTS, analyses, settings: SETTINGS, skipRules: new Set(['R-Q']), log: () => {} });
    expect(off.ruleHits).toEqual({});
    expect([off.predicted, off.matched]).toEqual([6, 3]);
  });

  it('breaks the scores down per signal type (session-31 step 1)', async () => {
    const r = await runEval({ labels: [LABEL_A, LABEL_B], repo, llm: fake(), prompts: PROMPTS, analyses: new MemoryAnalysisRepo(), settings: SETTINGS, log: () => {} });
    expect(r.perType).toEqual({
      capex_cycle: { expected: 0, predicted: 1, matched: 0, evidenceOk: 1 },
      demand_inflection: { expected: 1, predicted: 1, matched: 1, evidenceOk: 1 },
      guidance_up: { expected: 1, predicted: 1, matched: 1, evidenceOk: 1 },
      tone_shift: { expected: 1, predicted: 1, matched: 0, evidenceOk: 0 },
    });
  });

  it('dry run sends nothing and prints the worst case of the uncached calls only', async () => {
    const llm = fake();
    const analyses = new MemoryAnalysisRepo();
    await runEval({ labels: [LABEL_A], repo, llm, prompts: PROMPTS, analyses, settings: SETTINGS, log: () => {} });
    const r = await runEval({ labels: [LABEL_A, LABEL_B], repo, llm, prompts: PROMPTS, analyses, settings: SETTINGS, dryRun: true, log: () => {} });
    expect(llm.calls).toBe(1);
    expect([r.calls, r.cached, r.toCall]).toEqual([0, 1, 1]);
    expect(r.worstCaseInr).toBeGreaterThan(0);
    expect(r.scored).toBe(1); // only the cached filing has an output to score
  });

  it('an unlabelled draft is listed as not labelled and not scored', async () => {
    const r = await runEval({ labels: [{ ...LABEL_B, labelled_by: null, labelled_at: null }], repo, llm: fake(), prompts: PROMPTS, analyses: new MemoryAnalysisRepo(), settings: SETTINGS, log: () => {} });
    expect([r.scored, r.calls, r.unlabelled]).toEqual([0, 0, 1]);
  });
});

describe('ce eval draft (B-25)', () => {
  const d = (id: number, stock: string, docType: EvalDoc['docType']) => ({ id, stock, docType, filedAt: new Date(`2026-10-${10 + id}T10:00:00Z`) });

  it('picks n filings spread over doc types and stocks', () => {
    const docs = [d(1, 'A', 'RESULTS'), d(2, 'A', 'RESULTS'), d(3, 'B', 'RESULTS'), d(4, 'A', 'TRANSCRIPT'), d(5, 'C', 'INVESTOR_PPT'), d(6, 'C', 'RESULTS')];
    expect(pickFilings(docs, 4).map((x) => x.id)).toEqual([1, 4, 5, 3]);
    expect(pickFilings(docs, 30).map((x) => x.id).sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('the quarter is the last quarter end before the filing', () => {
    expect(quarterOf(new Date('2026-10-23T09:00:00Z'))).toBe('2026-09-30');
    expect(quarterOf(new Date('2026-07-15T09:00:00Z'))).toBe('2026-06-30');
    expect(quarterOf(new Date('2026-05-02T09:00:00Z'))).toBe('2026-03-31');
  });

  it('a draft pre-fills the model signals as proposed, with expected_signals empty and no labeller', () => {
    const label = draftLabel({ stock: 'ABCBANK', sha256: sha('a'), docType: 'RESULTS', documentId: 1, url: 'https://x/a.pdf', filedAt: new Date('2026-10-23T09:00:00Z'), proposed: RESULTS_OUT.qual_signals, textByPage: PAGES_A, metrics: { pat: 100.4 } });
    expect(EvalLabelSchema.parse(label)).toEqual(label);
    expect(label.expected_signals).toEqual([]);
    expect(label.labelled_by).toBeNull();
    expect(label.proposed!.map((p) => [p.type, p.page, p.quote_found])).toEqual([['guidance_up', 3, true], ['tone_shift', 3, false], ['capex_cycle', 1, true]]);
    const sheet = labelSheet([{ file: 'eval/filings/a.yaml', label }]);
    expect(sheet).toContain('| ABCBANK RESULTS 2026-09-30 | [p. 3](https://x/a.pdf#page=3) | guidance_up positive |');
    expect(sheet.split('\n').filter((l) => l.startsWith('| ABCBANK')).length).toBe(3);
  });

  it('the sheet still lists a filing with no proposed signal, so a missed one can be added', () => {
    const label = draftLabel({ stock: 'XYZFIN', sha256: sha('b'), docType: 'TRANSCRIPT', documentId: 2, url: 'https://x/b.pdf', filedAt: new Date('2026-10-23T09:00:00Z'), proposed: null, textByPage: PAGES_B, metrics: {} });
    expect(labelSheet([{ file: 'b.yaml', label }])).toContain('| XYZFIN TRANSCRIPT 2026-09-30 | [doc](https://x/b.pdf) | (not analysed yet) |');
  });

  describe('re-running the draft (session-25 step 2)', () => {
    const base = { stock: 'ABCBANK', sha256: sha('a'), docType: 'RESULTS' as const, documentId: 1, url: 'https://x/a.pdf', filedAt: new Date('2026-10-23T09:00:00Z'), textByPage: PAGES_A, metrics: { pat: 100.4 } };
    const old = draftLabel({ ...base, proposed: RESULTS_OUT.qual_signals });

    it('keeps an existing proposed when the new one is null or empty', () => {
      for (const proposed of [null, []]) {
        const fresh = draftLabel({ ...base, proposed });
        expect(mergeDraft(old, fresh)).toEqual({ ...fresh, proposed: old.proposed });
      }
    });

    it('a new non-empty proposed replaces the old one; with no file the draft is written as is', () => {
      const fresh = draftLabel({ ...base, proposed: RESULTS_OUT.qual_signals.slice(0, 1) });
      expect(mergeDraft(old, fresh)).toEqual(fresh);
      expect(mergeDraft(undefined, fresh)).toEqual(fresh);
      const none = draftLabel({ ...base, proposed: null });
      expect(mergeDraft(undefined, none)).toEqual(none);
    });

    it('a labelled file (non-empty expected_signals, or a labeller) is never overwritten', () => {
      const fresh = draftLabel({ ...base, proposed: null });
      const withExpected: EvalLabel = { ...old, expected_signals: [{ type: old.proposed![0]!.type, polarity: old.proposed![0]!.polarity, page: 1, quote: 'q' }] };
      expect(mergeDraft(withExpected, fresh)).toBe('keep');
      expect(mergeDraft({ ...old, labelled_by: 'milind', labelled_at: '2026-10-26' }, fresh)).toBe('keep');
    });
  });
});
