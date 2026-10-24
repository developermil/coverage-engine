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
