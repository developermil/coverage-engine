import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const Price = z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }); // USD per MTok

const LlmSettings = z.object({
  provider: z.literal('anthropic'),
  models: z.object({ analysis: z.string().min(1), triage: z.string().min(1) }),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  max_output_tokens: z.number().int().positive(),
  prices_usd_per_mtok: z.record(z.string(), Price),
  usd_inr: z.number().positive(),
  gst_factor: z.number().min(1),
  budget_inr_daily: z.number().positive(),
});
export type LlmSettings = z.infer<typeof LlmSettings>;

const Settings = z.object({ llm: LlmSettings });

const DEFAULT_PATH = new URL('../../../../config/settings.yaml', import.meta.url);

export function loadLlmSettings(path: URL | string = DEFAULT_PATH): LlmSettings {
  const r = Settings.safeParse(parse(readFileSync(path, 'utf8')));
  if (!r.success) throw new Error(`config/settings.yaml: ${z.prettifyError(r.error)}`);
  for (const m of Object.values(r.data.llm.models)) {
    if (!r.data.llm.prices_usd_per_mtok[m]) throw new Error(`config/settings.yaml: no price for model ${m}`);
  }
  return r.data.llm;
}
