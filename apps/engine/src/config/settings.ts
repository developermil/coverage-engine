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
  usd_inr: z.number().positive(), // one FX rate for every estimate, reservation and cap (Milind, 26 Oct: ₹95)
  gst: z.number().min(0).max(1), // GST on the card charge (0.18); caps compare the incl-GST ₹
  batch_price: z.number().positive().max(1), // Message Batches API price as a share of the standard one (D81: 0.5)
  budget_inr_daily: z.number().positive(),
  budget_inr_backfill: z.number().positive(), // the daily cap for a `--backfill` run (B-14)
});
export type LlmSettings = z.infer<typeof LlmSettings>;

/** The cap for today's (IST) spend: the backfill override for a backfill run, the daily cap otherwise. */
export const budgetFor = (s: LlmSettings, backfill: boolean) => (backfill ? s.budget_inr_backfill : s.budget_inr_daily);

const DigestSettings = z.object({
  max_cards: z.number().int().positive(),
  card_threshold: z.number().positive(),
  stale_days: z.number().int().positive(),
});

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

/** spec §6–§7: digest settings in config/settings.yaml. */
export function loadDigestSettings(path: URL | string = DEFAULT_PATH): { maxCards: number; cardThreshold: number; staleDays: number } {
  const r = z.object({ digest: DigestSettings }).safeParse(parse(readFileSync(path, 'utf8')));
  if (!r.success) throw new Error(`config/settings.yaml: ${z.prettifyError(r.error)}`);
  const d = r.data.digest;
  return { maxCards: d.max_cards, cardThreshold: d.card_threshold, staleDays: d.stale_days };
}

/**
 * D96: `delivery.live` (default false): false sends every tenant's digest to SMTP_USER only, marked [SHADOW <tenant id>].
 * D108: `DELIVERY_LIVE=true|false` in the environment (.env, read when the container is created) wins over the yaml.
 */
export function loadDeliverySettings(path: URL | string = DEFAULT_PATH, env: Record<string, string | undefined> = process.env): { live: boolean; from: 'DELIVERY_LIVE' | 'settings.yaml' } {
  const over = env.DELIVERY_LIVE?.trim().toLowerCase();
  if (over !== undefined && over !== '') {
    if (over !== 'true' && over !== 'false') throw new Error(`DELIVERY_LIVE must be true or false, got "${env.DELIVERY_LIVE}"`);
    return { live: over === 'true', from: 'DELIVERY_LIVE' };
  }
  const r = z.object({ delivery: z.object({ live: z.boolean().default(false) }).default({ live: false }) }).safeParse(parse(readFileSync(path, 'utf8')));
  if (!r.success) throw new Error(`config/settings.yaml: ${z.prettifyError(r.error)}`);
  return { live: r.data.delivery.live, from: 'settings.yaml' };
}
