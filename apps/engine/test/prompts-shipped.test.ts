import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyseDocument, analysisSchema, MemoryAnalysisRepo } from '../src/analyse/analyse.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompts, PROMPTS_DIR } from '../src/llm/prompt.ts';
import type { PromptSpec } from '../src/llm/types.ts';
import { QUAL_TYPES } from '../src/signals/qual.ts';

// B-11 (D47): the shipped prompts, checked for shape with FakeLLM only. NOT QUALITY-PROVEN: no real-LLM run of these versions yet.
const prompts = loadPrompts();
const byId = (id: string) => prompts.find((p) => p.id === id)!;
const sig = { type: 'guidance_up', direction: 'positive', severity: 3, summary: 's', evidence_page: 2, evidence_quote: 'We raise FY27 loan growth guidance to 18 to 20 per cent.' };
const ANSWERS: Record<string, unknown> = {
  results_summary: { headline: 'NII +12 %', drivers: ['loan growth'], guidance: '', red_flags: [], sector_metrics: [{ label: 'GNPA', value: '1.33 %', page: 3 }], qual_signals: [sig] },
  transcript_analysis: { tone: 'better', guidance: 'loan growth 18–20 %', key_points: ['deposit growth'], analyst_concerns: ['unsecured book'], sector_metrics: [], qual_signals: [sig] },
  investor_ppt: { headline: 'AUM ₹4.2 lakh cr', strategy: ['branch expansion'], kpis: [{ label: 'AUM', value: '₹4.2 lakh cr', page: 5 }], qual_signals: [] },
};

describe('shipped prompts (B-11, D47)', () => {
  it('ships results_summary v3, transcript_analysis v1, investor_ppt v1', () => {
    expect(prompts.map((p) => `${p.id}@${p.version}`).sort()).toEqual(['investor_ppt@1', 'results_summary@3', 'transcript_analysis@1']);
  });

  it('each doc type is read by exactly one prompt (RESULTS, TRANSCRIPT, INVESTOR_PPT); none reads audio or OTHER', () => {
    const owners = (t: PromptSpec['appliesTo'][number]) => prompts.filter((p) => p.appliesTo.includes(t)).map((p) => p.id);
    expect(owners('RESULTS')).toEqual(['results_summary']);
    expect(owners('TRANSCRIPT')).toEqual(['transcript_analysis']);
    expect(owners('INVESTOR_PPT')).toEqual(['investor_ppt']);
    expect([...owners('CONCALL_AUDIO'), ...owners('OTHER')]).toEqual([]);
  });

  it('every prompt asks for qual_signals with the core types and an exact page + quote', () => {
    for (const p of prompts) {
      const q = (p.outputSchema as { properties: { qual_signals: { items: { required: string[]; properties: { type: { enum: string[] } } } } } }).properties.qual_signals;
      expect(q.items.properties.type.enum, p.id).toEqual([...QUAL_TYPES]);
      expect(q.items.required, p.id).toEqual(expect.arrayContaining(['evidence_page', 'evidence_quote']));
      expect(p.system, p.id).toMatch(/copied exactly, character for character/);
      expect(p.system, p.id).toMatch(/\[page N\]/);
    }
  });

  it('every prompt is BFSI-aware: bank/NBFC/insurer metrics named, numbers only as quoted', () => {
    for (const p of prompts) {
      for (const term of ['NIM', 'GNPA', 'NNPA', 'credit cost', 'CASA', 'AUM', 'capital adequacy', 'VNB']) expect(p.system, `${p.id}: ${term}`).toContain(term);
      expect(p.system, p.id).toMatch(/do not compute/i);
    }
  });

  it('each prompt file says it is NOT QUALITY-PROVEN until a real-LLM run', () => {
    for (const p of prompts) expect(readFileSync(join(PROMPTS_DIR, 'core', `${p.id}.yaml`), 'utf8'), p.id).toMatch(/^# NOT QUALITY-PROVEN/m);
  });

  for (const id of ['results_summary', 'transcript_analysis', 'investor_ppt']) {
    it(`${id}: a FakeLLM answer of the right shape validates and is stored; a wrong one fails (the real client's 1 repair retry is counted by analyseDocument)`, async () => {
      const prompt = byId(id);
      expect(analysisSchema(prompt).safeParse(ANSWERS[id]).success).toBe(true);
      const repo = new MemoryAnalysisRepo();
      const ok = await analyseDocument({ llm: new FakeLLMClient([ANSWERS[id]]), prompt, repo, doc: { id: 1, sha256: 'a'.repeat(64) }, stock: { name: 'HDFC Bank Limited', nseSymbol: 'HDFCBANK' }, textByPage: ['p1', 'p2'], prevMetrics: {}, log: () => {} });
      expect(ok.kind).toBe('new');
      const bad = { ...(ANSWERS[id] as object), qual_signals: [{ ...sig, type: 'made_up' }] };
      const llm = new FakeLLMClient([bad]);
      const failed = await analyseDocument({ llm, prompt, repo: new MemoryAnalysisRepo(), doc: { id: 2, sha256: 'b'.repeat(64) }, stock: { name: 'X', nseSymbol: 'X' }, textByPage: ['p1'], prevMetrics: {}, log: () => {} });
      expect([failed.kind, failed.calls]).toEqual(['failed', 2]);
    });
  }
});

// D101 (S34): R1–R3 as prompt rules, a no-go on the eval set (precision 52.5 %, recall 54.4 %); kept as drafts outside the registry.
describe('D101 prompt drafts (not shipped)', () => {
  const drafts = loadPrompts(join(PROMPTS_DIR, '..', 'eval', 'prompts-d101'));
  it('load, carry R1–R3, and keep the shipped output schema and max_output_tokens (D40)', () => {
    expect(drafts.map((p) => `${p.id}@${p.version}`).sort()).toEqual(['investor_ppt@2', 'results_summary@4', 'transcript_analysis@2']);
    for (const d of drafts) {
      const text = d.system.replace(/\s+/g, ' ');
      expect(text, d.id).toContain('Quote a sentence or a bullet in words; never a table row or bare numbers. When the evidence is only in a table, emit no signal.');
      expect(text, d.id).toContain('is guidance_up or guidance_down, never tone_shift or demand_inflection. guidance_up is always positive, guidance_down always negative.');
      expect(text, d.id).toContain('regulatory re-categorisation filings, and past milestones on history slides.');
      expect(d.outputSchema, d.id).toEqual(byId(d.id).outputSchema);
      expect(d.maxOutputTokens, d.id).toBe(byId(d.id).maxOutputTokens);
    }
  });
});
