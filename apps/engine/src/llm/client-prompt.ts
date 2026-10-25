import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import type { MetricName } from '../xbrl/parse.ts';
import { outputZod } from './prompt.ts';
import type { PromptSpec } from './types.ts';

// B-27 (spec §8 Two-layer prompts): a client prompt is owned by one tenant and `extends` one core prompt. It receives the
// core prompt's output and the document text, and its output schema is built here from its questions, never written
// by the client: it can hold only client sections, so it can never create or delete a core signal.

export const TENANT_PROMPTS_DIR = fileURLToPath(new URL('../../../../tenants/', import.meta.url)).replace(/[\\/]$/, '');

/** What a client prompt may output. `qual_signals` is core-only. */
export const CLIENT_SECTIONS = ['checklist_answers', 'client_flags', 'display_facts'] as const;
export type ClientSection = (typeof CLIENT_SECTIONS)[number];
/** D52 (2): display-only facts read from the filing with page + exact quote; never a quant input (D5). */
export const DISPLAY_FACTS = ['gross_stage3_pct', 'net_stage3_pct'] as const;
/** XBRL metrics a question may show beside its answer (D5: stored XBRL values, not the model's numbers). */
export const FIGURE_METRICS = ['nii', 'pat_owners', 'interest_earned', 'interest_income', 'gnpa_pct', 'nnpa_pct', 'net_premium_earned', 'gross_premium', 'solvency_ratio', 'persistency_13m', 'persistency_61m'] as const satisfies readonly MetricName[];

/** The inputs a client prompt gets: the core prompt's inputs minus metrics, plus the core output and the questions. */
export const CLIENT_INPUTS = ['stock.name', 'stock.nse_symbol', 'doc.text', 'core.output', 'questions'] as const;
const PLACEHOLDER = /\{\{\s*([\w.]+)\s*(\|\s*json\s*)?\}\}/g;
const CORE_ONLY = 'qual_signals is core-only: a client prompt cannot create or delete core signals (spec §8)';

const Question = z.strictObject({
  id: z.string().regex(/^[a-z0-9_]+$/),
  text: z.string().min(1),
  figures: z.array(z.enum(FIGURE_METRICS)).optional(),
});
const ClientFile = z.strictObject({
  id: z.string().regex(/^[a-z0-9_]+$/),
  layer: z.literal('client'),
  extends: z.string().min(1),
  version: z.number().int().positive(),
  max_output_tokens: z.number().int().positive().max(16000).optional(),
  questions: z.array(Question).min(1),
  output_sections: z.array(z.enum(CLIENT_SECTIONS)).min(1),
  system: z.string().min(1),
  user: z.string().min(1),
});

export interface ClientPromptSpec {
  id: string;
  version: number;
  extends: string;
  questions: z.infer<typeof Question>[];
  sections: ClientSection[];
  /** What the LLM client runs: tier, applies_to and max_input_pages of the core prompt; schema built from the questions. */
  prompt: PromptSpec;
}

const evidence = { page: { type: 'integer' }, quote: { type: 'string' } };
const SECTION_SCHEMAS = (questionIds: string[]): Record<ClientSection, Record<string, unknown>> => ({
  checklist_answers: {
    type: 'array',
    items: {
      type: 'object', additionalProperties: false, required: ['question_id', 'addressed', 'answer', 'page', 'quote'],
      properties: { question_id: { type: 'string', enum: questionIds }, addressed: { type: 'boolean' }, answer: { type: 'string' }, ...evidence },
    },
  },
  client_flags: {
    type: 'array',
    items: { type: 'object', additionalProperties: false, required: ['flag', 'page', 'quote'], properties: { flag: { type: 'string' }, ...evidence } },
  },
  display_facts: {
    type: 'array',
    items: {
      type: 'object', additionalProperties: false, required: ['label', 'value', 'page', 'quote'],
      properties: { label: { type: 'string', enum: [...DISPLAY_FACTS] }, value: { type: 'string' }, ...evidence },
    },
  },
});

/** Throws on a bad file: unknown fields (an own output_schema included), a core-only section, an unknown core prompt or input. */
export function parseClientPrompt(text: string, cores: PromptSpec[]): ClientPromptSpec {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new Error(`client prompt file: YAML: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    if (JSON.stringify(r.output_schema ?? null).includes('qual_signals') || (Array.isArray(r.output_sections) && r.output_sections.includes('qual_signals'))) {
      throw new Error(`client prompt file: ${CORE_ONLY}`);
    }
  }
  const r = ClientFile.safeParse(raw);
  if (!r.success) throw new Error(`client prompt file: ${z.prettifyError(r.error)}`);
  const f = r.data;
  const core = cores.find((p) => p.id === f.extends);
  if (!core) throw new Error(`client prompt file: extends "${f.extends}": no such core prompt (${cores.map((p) => p.id).join(', ')})`);
  const ids = f.questions.map((q) => q.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`client prompt file: duplicate question id "${dup}"`);
  const unknown = [...`${f.system}\n${f.user}`.matchAll(PLACEHOLDER)].map((m) => m[1]!).filter((x) => !(CLIENT_INPUTS as readonly string[]).includes(x));
  if (unknown.length) throw new Error(`client prompt file: unknown input(s) ${unknown.map((x) => `{{${x}}}`).join(', ')}; known: ${CLIENT_INPUTS.join(', ')}`);
  const sections = [...new Set(f.output_sections)];
  const all = SECTION_SCHEMAS(ids);
  const prompt: PromptSpec = {
    id: f.id,
    version: f.version,
    appliesTo: core.appliesTo,
    modelTier: core.modelTier,
    maxInputPages: core.maxInputPages,
    ...(f.max_output_tokens === undefined ? {} : { maxOutputTokens: f.max_output_tokens }),
    system: f.system,
    user: f.user,
    outputSchema: { type: 'object', additionalProperties: false, required: sections, properties: Object.fromEntries(sections.map((s) => [s, all[s]])) },
  };
  outputZod(prompt); // the built schema must convert
  return { id: f.id, version: f.version, extends: f.extends, questions: f.questions, sections, prompt };
}

export const loadClientPrompt = (path: string, cores: PromptSpec[]) => {
  try {
    return parseClientPrompt(readFileSync(path, 'utf8'), cores);
  } catch (err) {
    throw new Error(`${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
};

/** The client output as zod: strict, so an output that carries qual_signals (or anything else) fails validation. */
export const clientOutputZod = (c: ClientPromptSpec) => outputZod(c.prompt);

/** The `{{questions}}` input: one numbered line per question, with its id. */
export const questionsText = (c: ClientPromptSpec) => c.questions.map((q, i) => `${i + 1}. [${q.id}] ${q.text}`).join('\n');
