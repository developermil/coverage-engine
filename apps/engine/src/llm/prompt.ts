import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import type { PromptSpec } from './types.ts';

const PromptFile = z.object({
  id: z.string().regex(/^[a-z0-9_]+$/),
  version: z.number().int().positive(),
  applies_to: z.array(z.enum(['RESULTS', 'ANNUAL_REPORT', 'TRANSCRIPT', 'CONCALL_AUDIO', 'INVESTOR_PPT', 'OTHER'])).min(1),
  model_tier: z.enum(['analysis', 'triage']),
  max_input_pages: z.number().int().positive(),
  system: z.string().min(1),
  user: z.string().min(1),
  output_schema: z.record(z.string(), z.unknown()),
});

export function parsePrompt(text: string): PromptSpec {
  const r = PromptFile.safeParse(parse(text));
  if (!r.success) throw new Error(`prompt file: ${z.prettifyError(r.error)}`);
  const p = r.data;
  return {
    id: p.id,
    version: p.version,
    appliesTo: p.applies_to,
    modelTier: p.model_tier,
    maxInputPages: p.max_input_pages,
    system: p.system,
    user: p.user,
    outputSchema: p.output_schema,
  };
}

const PROMPTS = new URL('../../../../prompts/', import.meta.url);

export const loadPrompt = (id: string, layer = 'core') => parsePrompt(readFileSync(new URL(`${layer}/${id}.yaml`, PROMPTS), 'utf8'));

/** The prompt's output_schema as zod (spec §4: converted at load). */
export const outputZod = (prompt: PromptSpec) => z.fromJSONSchema(prompt.outputSchema as Parameters<typeof z.fromJSONSchema>[0]);

/** `{{a.b}}` inserts the value (strings as-is), `{{a.b | json}}` inserts JSON. A missing input throws. */
export function render(template: string, inputs: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*(\|\s*json\s*)?\}\}/g, (_, path: string, json: string | undefined) => {
    let v: unknown = inputs;
    for (const key of path.split('.')) v = v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
    if (v === undefined) throw new Error(`prompt input missing: ${path}`);
    return json || typeof v !== 'string' ? JSON.stringify(v) : v;
  });
}
