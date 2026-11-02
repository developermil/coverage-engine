import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import type { PromptSpec } from './types.ts';
import type { DocType } from '../sources/types.ts';

const PromptFile = z.strictObject({
  id: z.string().regex(/^[a-z0-9_]+$/),
  version: z.number().int().positive(),
  // B-15: a digest-stage prompt (scenario_writer) reads stored signals, not a document: no applies_to / max_input_pages
  stage: z.enum(['analyse', 'digest']).default('analyse'),
  applies_to: z.array(z.enum(['RESULTS', 'ANNUAL_REPORT', 'TRANSCRIPT', 'CONCALL_AUDIO', 'INVESTOR_PPT', 'OTHER'])).min(1).optional(),
  model_tier: z.enum(['analysis', 'triage']),
  max_input_pages: z.number().int().positive().optional(),
  max_output_tokens: z.number().int().positive().max(16000).optional(), // D40: else llm.max_output_tokens
  system: z.string().min(1),
  user: z.string().min(1),
  output_schema: z.looseObject({ type: z.literal('object') }),
}).superRefine((p, ctx) => {
  for (const k of ['applies_to', 'max_input_pages'] as const) {
    if (p.stage === 'analyse' && p[k] === undefined) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required` });
    if (p.stage === 'digest' && p[k] !== undefined) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is not used by a digest-stage prompt` });
  }
});

/** The inputs the Analyse stage passes to every prompt (B-10 templating contract). */
export const PROMPT_INPUTS = ['stock.name', 'stock.nse_symbol', 'metrics.prev', 'doc.text'] as const;
/** B-15: the inputs the digest passes to a digest-stage prompt. */
export const DIGEST_PROMPT_INPUTS = ['stock.name', 'stock.nse_symbol', 'signals'] as const;
const PLACEHOLDER = /\{\{\s*([\w.]+)\s*(\|\s*json\s*)?\}\}/g;

/** Throws on YAML syntax, missing or unknown fields, or an output_schema zod cannot take. */
export function parsePrompt(text: string): PromptSpec {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new Error(`prompt file: YAML: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const r = PromptFile.safeParse(raw);
  if (!r.success) throw new Error(`prompt file: ${z.prettifyError(r.error)}`);
  const p = r.data;
  const spec: PromptSpec = {
    id: p.id,
    version: p.version,
    ...(p.stage === 'digest' ? { stage: 'digest' as const } : {}),
    appliesTo: p.applies_to ?? [],
    modelTier: p.model_tier,
    maxInputPages: p.max_input_pages ?? 0,
    ...(p.max_output_tokens === undefined ? {} : { maxOutputTokens: p.max_output_tokens }),
    system: p.system,
    user: p.user,
    outputSchema: p.output_schema,
  };
  const problems = schemaProblems(p.output_schema, 'output_schema');
  if (problems.length) throw new Error(`prompt file: ${problems.join('; ')}`);
  try {
    outputZod(spec);
  } catch (err) {
    throw new Error(`prompt file: output_schema: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  return spec;
}

const JSON_TYPES = ['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'];
const KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'anyOf', 'oneOf', 'allOf',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern', 'format', 'description', 'title', 'default',
]);

/** z.fromJSONSchema accepts `type: strng` or `requird:` and turns them into a schema that lets anything through. */
function schemaProblems(node: unknown, at: string): string[] {
  if (node === true || node === false) return [];
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return [`${at}: expected a schema object`];
  const s = node as Record<string, unknown>;
  const out = Object.keys(s).filter((k) => !KEYWORDS.has(k)).map((k) => `${at}: unknown keyword "${k}"`);
  for (const t of s.type === undefined ? [] : [s.type].flat()) if (!JSON_TYPES.includes(t as string)) out.push(`${at}.type: "${String(t)}" is not one of ${JSON_TYPES.join(', ')}`);
  if (s.properties !== undefined) {
    if (s.properties === null || typeof s.properties !== 'object') out.push(`${at}.properties: expected an object`);
    else for (const [k, v] of Object.entries(s.properties)) out.push(...schemaProblems(v, `${at}.properties.${k}`));
  }
  if (s.items !== undefined) out.push(...schemaProblems(s.items, `${at}.items`));
  if (s.additionalProperties !== undefined) out.push(...schemaProblems(s.additionalProperties, `${at}.additionalProperties`));
  for (const k of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(s[k])) (s[k] as unknown[]).forEach((v, i) => out.push(...schemaProblems(v, `${at}.${k}[${i}]`)));
  return out;
}

/** A stage prompt may only use the inputs the Analyse stage provides. */
function checkInputs(p: PromptSpec): PromptSpec {
  const known: readonly string[] = p.stage === 'digest' ? DIGEST_PROMPT_INPUTS : PROMPT_INPUTS;
  const unknown = [...`${p.system}\n${p.user}`.matchAll(PLACEHOLDER)].map((m) => m[1]!).filter((x) => !known.includes(x));
  if (unknown.length) throw new Error(`prompt file: unknown input(s) ${unknown.map((x) => `{{${x}}}`).join(', ')}; known: ${known.join(', ')}`);
  return p;
}

export const PROMPTS_DIR = fileURLToPath(new URL('../../../../prompts/', import.meta.url));

export const loadPrompt = (id: string, layer = 'core') => checkInputs(parsePrompt(readFileSync(join(PROMPTS_DIR, layer, `${id}.yaml`), 'utf8')));

/**
 * B-10 registry: every prompts/**\/*.yaml, read from disk on each call, so a file an analyst adds or bumps is used by
 * the next `ce run analyse` with no code change. D38: an invalid file is left out and listed as `<file>: <problem>` in
 * `skipped`, so one bad file does not stop the run.
 */
export function loadPromptRegistry(dir = PROMPTS_DIR): { prompts: PromptSpec[]; skipped: string[]; digest: PromptSpec[] } {
  const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.ya?ml$/.test(f)).sort();
  const errors: string[] = [];
  const byId = new Map<string, string>();
  const prompts: PromptSpec[] = [];
  const digest: PromptSpec[] = [];
  for (const f of files) {
    const name = relative(dir, join(dir, f)).split(sep).join('/');
    try {
      const p = checkInputs(parsePrompt(readFileSync(join(dir, f), 'utf8')));
      const base = name.replace(/^.*\//, '').replace(/\.ya?ml$/, '');
      if (p.id !== base) throw new Error(`id "${p.id}" must match the file name "${base}"`);
      const other = byId.get(p.id);
      if (other) throw new Error(`id "${p.id}" already defined in ${other}`);
      byId.set(p.id, name);
      (p.stage === 'digest' ? digest : prompts).push(p); // B-15: digest-stage prompts never run in the analyse stage
    } catch (err) {
      errors.push(`${name}: ${(err instanceof Error ? err.message : String(err)).replace(/^prompt file: /, '')}`);
    }
  }
  return { prompts, skipped: errors, digest };
}

/** The registry, strict: any invalid file rejects the whole load, naming the file and the problem. */
export function loadPrompts(dir = PROMPTS_DIR): PromptSpec[] {
  const { prompts, skipped } = loadPromptRegistry(dir);
  if (skipped.length) throw new PromptRegistryError(`${skipped.length} invalid prompt file(s) in ${dir}:\n${skipped.join('\n')}`);
  return prompts;
}

export class PromptRegistryError extends Error {}

/** The prompt's output_schema as zod (spec §4: converted at load). */
export const outputZod = (prompt: PromptSpec) => z.fromJSONSchema(prompt.outputSchema as Parameters<typeof z.fromJSONSchema>[0]);

/** `{{a.b}}` inserts the value (strings as-is), `{{a.b | json}}` inserts JSON. A missing input throws. */
export function render(template: string, inputs: Record<string, unknown>): string {
  return template.replace(PLACEHOLDER, (_, path: string, json: string | undefined) => {
    let v: unknown = inputs;
    for (const key of path.split('.')) v = v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
    if (v === undefined) throw new Error(`prompt input missing: ${path}`);
    return json || typeof v !== 'string' ? JSON.stringify(v) : v;
  });
}

/**
 * D122 (1)(5): what the digest needs from the core prompts: the doc types they analyse (the backlog counts only these)
 * and each type's max_input_pages (the smallest when two prompts read the same type).
 */
export function promptDocInfo(prompts: Pick<PromptSpec, 'appliesTo' | 'maxInputPages'>[]): { analysedDocTypes: DocType[]; maxInputPages: Partial<Record<DocType, number>> } {
  const maxInputPages: Partial<Record<DocType, number>> = {};
  for (const p of prompts) for (const t of p.appliesTo) maxInputPages[t] = Math.min(maxInputPages[t] ?? Infinity, p.maxInputPages);
  return { analysedDocTypes: [...new Set(prompts.flatMap((p) => p.appliesTo))], maxInputPages };
}
