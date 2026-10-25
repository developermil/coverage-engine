import type { PrismaClient } from '@ce/db';
import type { LlmSettings } from '../config/settings.ts';

/** `llm_spend_daily` (spec §3), keyed by IST date YYYY-MM-DD. */
export interface SpendRepo {
  spentInr(date: string): Promise<number>;
  addInr(date: string, inr: number): Promise<void>;
}

export const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Usage tokens × configured USD price × FX rate × GST factor. Unknown models are priced at the dearest configured one. */
export function costInr(settings: LlmSettings, model: string, inputTokens: number, outputTokens: number): { inr: number; priced: string } {
  const prices = settings.prices_usd_per_mtok;
  let priced = model;
  if (!prices[priced]) priced = Object.keys(prices).sort((a, b) => prices[b]!.output - prices[a]!.output)[0]!;
  const p = prices[priced]!;
  return { inr: ((inputTokens * p.input + outputTokens * p.output) / 1e6) * settings.usd_inr * settings.gst_factor, priced };
}

/** Text sent to the model rarely tokenises at under 2 bytes a token (English ≈ 4, number-heavy filings ≈ 2.5–3). */
const BYTES_PER_TOKEN_FLOOR = 2;

/**
 * I4 (B-14): the most the next call can cost: its input at ≤ 1 token per 2 bytes, plus max_output_tokens, which the API
 * never exceeds. A call is sent only if today's spend plus this stays within the cap. D40: `maxOutputTokens` is the
 * prompt's own cap when it has one.
 */
export function worstCaseInr(settings: LlmSettings, model: string, inputBytes: number, maxOutputTokens = settings.max_output_tokens): number {
  return costInr(settings, model, Math.ceil(inputBytes / BYTES_PER_TOKEN_FLOOR), maxOutputTokens).inr;
}

export class MemorySpendRepo implements SpendRepo {
  readonly days = new Map<string, number>();

  async spentInr(date: string) {
    return this.days.get(date) ?? 0;
  }

  async addInr(date: string, inr: number) {
    this.days.set(date, (this.days.get(date) ?? 0) + inr);
  }
}

export class PrismaSpendRepo implements SpendRepo {
  private readonly db: PrismaClient;

  constructor(db: PrismaClient) {
    this.db = db;
  }

  async spentInr(date: string) {
    const row = await this.db.llmSpendDaily.findUnique({ where: { date: new Date(`${date}T00:00:00Z`) } });
    return row ? Number(row.costInr) : 0;
  }

  async addInr(date: string, inr: number) {
    const d = new Date(`${date}T00:00:00Z`);
    await this.db.llmSpendDaily.upsert({ where: { date: d }, create: { date: d, costInr: inr }, update: { costInr: { increment: inr } } });
  }
}

/**
 * B-27 per-run budget: the cap applies to this run's spend only (today's other spend does not count against it), while
 * every call is still added to the day's table so the digest footer and later runs see it.
 */
export class RunSpendRepo implements SpendRepo {
  private readonly day: SpendRepo;
  private spent = 0;

  constructor(day: SpendRepo) {
    this.day = day;
  }

  async spentInr() {
    return this.spent;
  }

  async addInr(date: string, inr: number) {
    this.spent += inr;
    await this.day.addInr(date, inr);
  }
}
