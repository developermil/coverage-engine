import type { PrismaClient } from '@ce/db';
import type { LlmSettings } from '../config/settings.ts';

/** `llm_spend_daily` (spec §3), keyed by IST date YYYY-MM-DD. */
export interface SpendRepo {
  spentInr(date: string): Promise<number>;
  /** `capInr`: the day total the call was checked against; the day keeps the largest (doctor I4 compares with it). */
  addInr(date: string, inr: number, capInr?: number): Promise<void>;
}

export const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** An estimate's three figures: $ (API, pre-GST), ₹ at usd_inr, ₹ incl GST (the one caps compare). */
export interface CostFigures {
  usd: number;
  inr: number;
  inrGst: number;
}

/** `batch`: the Message Batches API price (D81, `batch_price` × the standard price). */
export interface PriceOpts {
  batch?: boolean;
}

/** Usage tokens × configured USD price (× batch_price for a batch), then ₹ at usd_inr and ₹ incl GST. Unknown models: dearest. */
export function costFigures(settings: LlmSettings, model: string, inputTokens: number, outputTokens: number, o: PriceOpts = {}): CostFigures & { priced: string } {
  const prices = settings.prices_usd_per_mtok;
  let priced = model;
  if (!prices[priced]) priced = Object.keys(prices).sort((a, b) => prices[b]!.output - prices[a]!.output)[0]!;
  const p = prices[priced]!;
  const usd = ((inputTokens * p.input + outputTokens * p.output) / 1e6) * (o.batch ? settings.batch_price : 1);
  return { ...toFigures(settings, usd), priced };
}

export const toFigures = (settings: LlmSettings, usd: number): CostFigures => ({ usd, inr: usd * settings.usd_inr, inrGst: usd * settings.usd_inr * (1 + settings.gst) });
/** ₹ incl GST back to the three figures (for totals summed in ₹). */
export const figuresFromInrGst = (settings: LlmSettings, inrGst: number): CostFigures => toFigures(settings, inrGst / settings.usd_inr / (1 + settings.gst));

/** One line, each figure labelled: "$3.00 (API, pre-GST) · ₹285 at ₹95/$ · ₹336 incl 18% GST". */
export function fmtFigures(settings: LlmSettings, f: CostFigures, digits = 0): string {
  return `$${f.usd.toFixed(2)} (API, pre-GST) · ₹${f.inr.toFixed(digits)} at ₹${settings.usd_inr}/$ · ₹${f.inrGst.toFixed(digits)} incl ${Math.round(settings.gst * 100)}% GST`;
}

/** The incl-GST ₹ of a call (logged spend, D39 reservations and caps). */
export function costInr(settings: LlmSettings, model: string, inputTokens: number, outputTokens: number, o: PriceOpts = {}): { inr: number; priced: string } {
  const f = costFigures(settings, model, inputTokens, outputTokens, o);
  return { inr: f.inrGst, priced: f.priced };
}

/** Text sent to the model rarely tokenises at under 2 bytes a token (English ≈ 4, number-heavy filings ≈ 2.5–3). */
const BYTES_PER_TOKEN_FLOOR = 2;

/**
 * I4 (B-14): the most the next call can cost: its input at ≤ 1 token per 2 bytes, plus max_output_tokens, which the API
 * never exceeds. A call is sent only if today's spend plus this stays within the cap. D40: `maxOutputTokens` is the
 * prompt's own cap when it has one.
 */
export function worstCaseInr(settings: LlmSettings, model: string, inputBytes: number, maxOutputTokens = settings.max_output_tokens, o: PriceOpts = {}): number {
  return costInr(settings, model, Math.ceil(inputBytes / BYTES_PER_TOKEN_FLOOR), maxOutputTokens, o).inr;
}

export class MemorySpendRepo implements SpendRepo {
  readonly days = new Map<string, number>();
  readonly caps = new Map<string, number>();

  async spentInr(date: string) {
    return this.days.get(date) ?? 0;
  }

  async addInr(date: string, inr: number, capInr?: number) {
    this.days.set(date, (this.days.get(date) ?? 0) + inr);
    if (capInr !== undefined) this.caps.set(date, Math.max(this.caps.get(date) ?? 0, capInr));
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

  async addInr(date: string, inr: number, capInr?: number) {
    const d = new Date(`${date}T00:00:00Z`);
    const row = await this.db.llmSpendDaily.upsert({ where: { date: d }, create: { date: d, costInr: inr, capInr }, update: { costInr: { increment: inr } } });
    if (capInr !== undefined && (row.capInr === null || Number(row.capInr) < capInr)) await this.db.llmSpendDaily.update({ where: { date: d }, data: { capInr } });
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

  /** A run cap allows the day's other spend plus the cap, so that day total is what is recorded. */
  async addInr(date: string, inr: number, capInr?: number) {
    const other = (await this.day.spentInr(date)) - this.spent;
    this.spent += inr;
    await this.day.addInr(date, inr, capInr === undefined ? undefined : other + capInr);
  }
}
