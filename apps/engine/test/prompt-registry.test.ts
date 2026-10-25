import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryAnalysisRepo } from '../src/analyse/analyse.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPromptRegistry, loadPrompts, PROMPTS_DIR, PromptRegistryError } from '../src/llm/prompt.ts';
import type { PromptSpec } from '../src/llm/types.ts';
import { runAnalyse } from '../src/stages/analyse.ts';
import { MemoryAnalyseStageRepo } from '../src/stages/memory-analyse-repo.ts';

const TRANSCRIPT_YAML = fileURLToPath(new URL('./fixtures/prompts/transcript_analysis.yaml', import.meta.url));
const stock = { name: 'Hindustan Unilever Limited', nseSymbol: 'HINDUNILVR' };
const answer = (p: PromptSpec) =>
  p.id === 'results_summary' ? { headline: 'h', drivers: [], guidance: 'g', red_flags: [], sector_metrics: [], qual_signals: [] } : { tone: 'same', qual_signals: [] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ce-prompts-'));
  mkdirSync(join(dir, 'core'));
  copyFileSync(join(PROMPTS_DIR, 'core', 'results_summary.yaml'), join(dir, 'core', 'results_summary.yaml'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** 4 RESULTS rows (3 distinct files: rows 1 and 2 are the same bytes, D21), 2 TRANSCRIPT, 1 ANNUAL_REPORT, 1 RESULTS needing OCR. */
function docs() {
  const repo = new MemoryAnalyseStageRepo();
  for (const [docType, c] of [['RESULTS', 'a'], ['RESULTS', 'a'], ['RESULTS', 'b'], ['RESULTS', 'c'], ['TRANSCRIPT', 'd'], ['TRANSCRIPT', 'e'], ['ANNUAL_REPORT', 'f']] as const) {
    repo.add({ sha256: c.repeat(64), docType, stock, pages: ['p1'] });
  }
  repo.add({ sha256: 'g'.repeat(64), docType: 'RESULTS', stock, pages: [''], needsOcr: true });
  return repo;
}

describe('prompt registry (B-10)', () => {
  it('loads the shipped prompts/', () => {
    expect(loadPrompts().map((p) => `${p.id}@${p.version}`).sort()).toEqual(['investor_ppt@1', 'results_summary@3', 'transcript_analysis@1']);
  });

  it('a new YAML file is picked up by the next run with 0 code changes', async () => {
    const repo = docs();
    const analyses = new MemoryAnalysisRepo();
    const llm = new FakeLLMClient(answer);
    const run = () => runAnalyse({ prompts: loadPrompts(dir), llm, repo, analyses, log: () => {} });

    const r1 = await run();
    expect(r1.byPrompt).toEqual({ 'results_summary@3': { new: 3, cached: 1, failed: 0 } });
    expect(r1.llmCalls).toBe(3);

    copyFileSync(TRANSCRIPT_YAML, join(dir, 'core', 'transcript_analysis.yaml'));
    const r2 = await run();
    expect(r2.byPrompt).toEqual({ 'results_summary@3': { new: 0, cached: 4, failed: 0 }, 'transcript_analysis@1': { new: 2, cached: 0, failed: 0 } });
    expect(r2.llmCalls).toBe(2);
    expect(llm.calls).toBe(5);
    expect(repo.rows.map((r) => r.status)).toEqual(['analysed', 'analysed', 'analysed', 'analysed', 'analysed', 'analysed', 'extracted', 'extracted']);
  });

  it('bumping a version re-analyses exactly the documents that prompt applies to', async () => {
    copyFileSync(TRANSCRIPT_YAML, join(dir, 'core', 'transcript_analysis.yaml'));
    const repo = docs();
    const analyses = new MemoryAnalysisRepo();
    const llm = new FakeLLMClient(answer);
    const run = () => runAnalyse({ prompts: loadPrompts(dir), llm, repo, analyses, log: () => {} });
    expect((await run()).llmCalls).toBe(5); // 3 distinct results files + 2 transcripts
    expect((await run()).llmCalls).toBe(0);

    const file = join(dir, 'core', 'results_summary.yaml');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^version: 3$/m, 'version: 4'));
    const r = await run();
    expect(r.byPrompt).toEqual({ 'results_summary@4': { new: 3, cached: 1, failed: 0 }, 'transcript_analysis@1': { new: 0, cached: 2, failed: 0 } });
    expect(r.llmCalls).toBe(3);
    expect(analyses.rows.map((x) => `${x.promptId}@${x.promptVersion}`).sort()).toEqual([
      ...Array(3).fill('results_summary@3'),
      ...Array(3).fill('results_summary@4'),
      ...Array(2).fill('transcript_analysis@1'),
    ]);
  });

  const valid = readFileSync(TRANSCRIPT_YAML, 'utf8');
  it.each([
    ['YAML syntax', valid.replace('applies_to: [TRANSCRIPT]', 'applies_to: [TRANSCRIPT'), /transcript_analysis\.yaml: YAML: .*line/s],
    ['missing field', valid.replace(/^model_tier: analysis\r?\n/m, ''), /transcript_analysis\.yaml: .*model_tier/s],
    ['unknown field (typo)', valid.replace('max_input_pages', 'max_pages'), /transcript_analysis\.yaml: .*max_pages/s],
    ['unknown doc type', valid.replace('[TRANSCRIPT]', '[CONCALL]'), /transcript_analysis\.yaml: .*applies_to/s],
    ['output_schema not an object', valid.replace(/^ {2}type: object$/m, '  type: array'), /transcript_analysis\.yaml: .*output_schema/s],
    ['output_schema type typo', valid.replace('tone: { type: string,', 'tone: { type: strng,'), /transcript_analysis\.yaml: output_schema\.properties\.tone\.type: "strng" is not one of/],
    ['output_schema keyword typo', valid.replace('required: [tone', 'requird: [tone'), /transcript_analysis\.yaml: output_schema: unknown keyword "requird"/],
    ['unknown template input', valid.replace('{{doc.text}}', '{{doc.txt}}'), /transcript_analysis\.yaml: unknown input\(s\) \{\{doc\.txt\}\}/],
    ['id differs from file name', valid.replace('id: transcript_analysis', 'id: transcripts'), /transcript_analysis\.yaml: id "transcripts" must match the file name/],
  ])('rejects an invalid file with a message naming it: %s', (_, text, message) => {
    writeFileSync(join(dir, 'core', 'transcript_analysis.yaml'), text);
    expect(() => loadPrompts(dir)).toThrow(PromptRegistryError);
    expect(() => loadPrompts(dir)).toThrow(message);
  });

  it('rejects a duplicate id in another folder', () => {
    mkdirSync(join(dir, 'extra'));
    copyFileSync(join(dir, 'core', 'results_summary.yaml'), join(dir, 'extra', 'results_summary.yaml'));
    expect(() => loadPrompts(dir)).toThrow(/extra\/results_summary\.yaml: id "results_summary" already defined in core\/results_summary\.yaml/);
  });

  it('one invalid file is skipped with a loud warning; the run uses the rest and lists the skip (B-12b)', async () => {
    writeFileSync(join(dir, 'core', 'transcript_analysis.yaml'), valid.replace('applies_to: [TRANSCRIPT]', 'applies_to: [TRANSCRIPT'));
    const reg = loadPromptRegistry(dir);
    expect(reg.prompts.map((p) => p.id)).toEqual(['results_summary']);
    expect(reg.skipped).toHaveLength(1);
    expect(reg.skipped[0]).toMatch(/^core\/transcript_analysis\.yaml: YAML: /);

    const logs: string[] = [];
    const r = await runAnalyse({ prompts: reg.prompts, skippedPrompts: reg.skipped, llm: new FakeLLMClient(answer), repo: docs(), analyses: new MemoryAnalysisRepo(), log: (m) => logs.push(m) });
    expect(r.ok).toBe(true);
    expect(r.byPrompt).toEqual({ 'results_summary@3': { new: 3, cached: 1, failed: 0 } });
    expect(r.skippedPrompts).toEqual(reg.skipped);
    expect(logs.filter((l) => /^WARNING: prompt file skipped: core\/transcript_analysis\.yaml: YAML: /.test(l))).toHaveLength(1);
  });
});
