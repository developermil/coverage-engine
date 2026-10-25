import { describe, expect, it } from 'vitest';
import { analyseDocument, MemoryAnalysisRepo, type ResultsSummary } from '../src/analyse/analyse.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt } from '../src/llm/prompt.ts';
import { verifyQuotes } from '../src/signals/qual.ts';

const PAGES = [
  'Hindustan Unilever Limited\nOutcome of Board Meeting',
  'Underlying volume growth of 4%.\nWe expect demand   to recover gradually in rural markets,\nsupported by good monsoon.',
];
const OUTPUT: ResultsSummary = {
  headline: 'Volumes up 4 %',
  drivers: ['rural'],
  guidance: 'gradual recovery',
  red_flags: [],
  sector_metrics: [],
  qual_signals: [
    { type: 'demand_inflection', direction: 'positive', severity: 3, summary: 'rural demand recovering', evidence_page: 2, evidence_quote: 'We expect demand to recover gradually in rural markets, supported by good monsoon.' },
    { type: 'guidance_up', direction: 'positive', severity: 4, summary: 'made up', evidence_page: 2, evidence_quote: 'We raise our margin guidance to 25%.' },
    { type: 'tone_shift', direction: 'neutral', severity: 2, summary: 'wrong page', evidence_page: 1, evidence_quote: 'Underlying volume growth of 4%.' },
  ],
};
const prompt = loadPrompt('results_summary');
const doc = { id: 7, sha256: 'a'.repeat(64) };
const stock = { name: 'Hindustan Unilever Limited', nseSymbol: 'HINDUNILVR' };

describe('qual signal quotes (B-09, spec §5)', () => {
  it('keeps a quote found on its page (whitespace/case-insensitive) or the next one (B-12: page ±1), drops invented quotes', () => {
    const r = verifyQuotes(OUTPUT.qual_signals!, PAGES);
    expect(r.kept.map((s) => [s.type, s.evidence_page])).toEqual([['demand_inflection', 2], ['tone_shift', 2]]);
    expect(r.dropped.map((d) => d.signal.type)).toEqual(['guidance_up']);
  });
});

describe('analyseDocument cache (B-09, D21)', () => {
  it('second run on the same doc_sha256 makes 0 new LLM calls', async () => {
    const llm = new FakeLLMClient([OUTPUT]);
    const repo = new MemoryAnalysisRepo();
    const first = await analyseDocument({ llm, prompt, repo, doc, stock, textByPage: PAGES, prevMetrics: {} });
    expect(first.kind).toBe('new');
    // D21: the duplicate filing (another document id, same bytes) hits the same analysis row
    const second = await analyseDocument({ llm, prompt, repo, doc: { ...doc, id: 8 }, stock, textByPage: PAGES, prevMetrics: {} });
    expect(second.kind).toBe('cached');
    expect(llm.calls).toBe(1);
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]).toMatchObject({ promptId: 'results_summary', promptVersion: 3, model: 'claude-sonnet-5-5', scope: 'core' });
  });

  it('stores the model that answered (server-side fallback) in the row and its key', async () => {
    const repo = new MemoryAnalysisRepo();
    const r = await analyseDocument({ llm: new FakeLLMClient([OUTPUT], 'claude-opus-4-8'), prompt, repo, doc, stock, textByPage: PAGES, prevMetrics: {}, log: () => {} });
    expect(r.kind).toBe('new');
    expect(repo.rows.map((x) => x.model)).toEqual(['claude-opus-4-8']);
    expect(await repo.find({ docSha256: doc.sha256, promptId: 'results_summary', promptVersion: 3, model: 'claude-opus-4-8', scope: 'core' })).not.toBeNull();
  });

  it('an LLM schema failure is reported as failed, nothing cached', async () => {
    const llm = new FakeLLMClient([{ headline: 'no signals key' }]);
    const repo = new MemoryAnalysisRepo();
    const r = await analyseDocument({ llm, prompt, repo, doc, stock, textByPage: PAGES, prevMetrics: {} });
    expect(r.kind).toBe('failed');
    expect(repo.rows).toHaveLength(0);
  });

  it('puts [page N] markers in the document text sent to the model', async () => {
    const llm = new FakeLLMClient([OUTPUT]);
    await analyseDocument({ llm, prompt, repo: new MemoryAnalysisRepo(), doc, stock, textByPage: PAGES, prevMetrics: {} });
    expect(llm.lastInputs?.doc).toMatchObject({ text: expect.stringContaining('[page 2]') });
  });
});
