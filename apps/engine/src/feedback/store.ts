import { createHash } from 'node:crypto';
import type { PrismaClient } from '@ce/db';
import { type ParsedFeedback, parseFeedback, replyDate } from './feedback.ts';

type Db = Pick<PrismaClient, 'digest' | 'cardFeedback' | 'stock'>;

export interface FeedbackRow {
  tenant: string;
  digestDate: string; // YYYY-MM-DD
  symbol: string;
  vote: 'Y' | 'N';
}

/** D119 rows: per tenant key, the date's card list (symbol + scoring signal types); null list = a row from before D119. */
export type DigestCards = Map<string, { symbol: string; types: string[] }[] | null>;

export interface FeedbackRepo {
  digestCards(date: string): Promise<DigestCards>;
  stockSymbols(): Promise<string[]>;
  /** Inserts; a row already there (same tenant, date, symbol, batch) is skipped. Returns the rows added. */
  insert(rows: (FeedbackRow & { rawText: string; importBatch: string })[]): Promise<number>;
  all(): Promise<FeedbackRow[]>;
}

const day = (d: string) => new Date(`${d}T00:00:00Z`);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

function cardsFromFooter(footer: unknown): DigestCards {
  const out: DigestCards = new Map();
  const tenants = footer && typeof footer === 'object' && 'tenants' in footer ? footer.tenants : null;
  if (!tenants || typeof tenants !== 'object') return out;
  for (const [k, v] of Object.entries(tenants as Record<string, unknown>)) {
    const list = v && typeof v === 'object' && 'list' in v && Array.isArray(v.list) ? v.list : null;
    out.set(k, list ? list.filter((c) => c && typeof c.symbol === 'string').map((c) => ({ symbol: c.symbol as string, types: Array.isArray(c.types) ? c.types.map(String) : [] })) : null);
  }
  return out;
}

export class PrismaFeedbackRepo implements FeedbackRepo {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }
  async digestCards(date: string): Promise<DigestCards> {
    const row = await this.db.digest.findUnique({ where: { forDate: day(date) }, select: { footer: true } });
    return cardsFromFooter(row?.footer);
  }
  async stockSymbols(): Promise<string[]> {
    return (await this.db.stock.findMany({ select: { nseSymbol: true, bseCode: true } })).flatMap((s) => [s.nseSymbol, s.bseCode].filter((x): x is string => !!x));
  }
  async insert(rows: (FeedbackRow & { rawText: string; importBatch: string })[]): Promise<number> {
    const r = await this.db.cardFeedback.createMany({ data: rows.map((x) => ({ ...x, digestDate: day(x.digestDate) })), skipDuplicates: true });
    return r.count;
  }
  async all(): Promise<FeedbackRow[]> {
    const rows = await this.db.cardFeedback.findMany({ orderBy: [{ digestDate: 'asc' }, { tenant: 'asc' }, { symbol: 'asc' }] });
    return rows.map((r) => ({ tenant: r.tenant, digestDate: ymd(r.digestDate), symbol: r.symbol, vote: r.vote === 'N' ? 'N' : 'Y' }));
  }
}

/** The batch key: the reply text with line ends and trailing spaces normalised, hashed with tenant and date. */
export const importBatch = (tenant: string, date: string, text: string) =>
  createHash('sha256').update(`${tenant}\n${date}\n${text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim()}`).digest('hex').slice(0, 16);

export interface ImportResult extends ParsedFeedback {
  date: string;
  tenant: string;
  inserted: number;
}

/**
 * D120 `ce feedback import`: the digest date from --date, else the reply's subject; the tenant from --tenant, else the only
 * tenant on that date's digest row (none → "-"). Known symbols = that tenant's cards on the date (D119 list), else every
 * stock symbol. Unknown symbols and unreadable answers are skipped and listed, never guessed.
 */
export async function importFeedback(o: { repo: FeedbackRepo; text: string; date?: string; tenant?: string }): Promise<ImportResult> {
  const date = o.date ?? replyDate(o.text);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('no digest date: the reply has no "Prebell feedback YYYY-MM-DD" subject; pass --date');
  const cards = await o.repo.digestCards(date);
  let tenant = o.tenant;
  if (!tenant) {
    const keys = [...cards.keys()];
    if (keys.length > 1) throw new Error(`digest ${date} has ${keys.length} tenants (${keys.join(', ')}); pass --tenant`);
    tenant = keys[0] ?? '-';
  }
  const list = cards.get(tenant);
  const known = list ? list.map((c) => c.symbol) : await o.repo.stockSymbols();
  const parsed = parseFeedback(o.text, known);
  const batch = importBatch(tenant, date, o.text);
  const inserted = parsed.votes.length
    ? await o.repo.insert(parsed.votes.map((v) => ({ tenant: tenant!, digestDate: date, symbol: v.symbol, vote: v.vote, rawText: v.rawText, importBatch: batch })))
    : 0;
  return { ...parsed, date, tenant, inserted };
}

type Counts = { y: number; n: number };
const add = (m: Map<string, Counts>, k: string, v: 'Y' | 'N') => {
  const c = m.get(k) ?? { y: 0, n: 0 };
  if (v === 'Y') c.y++;
  else c.n++;
  m.set(k, c);
};

/** D120 `ce feedback report`: Y / N counts per card (tenant, date, symbol), per tenant, per scoring signal type. No weights. */
export function feedbackReport(rows: FeedbackRow[], typesOf: (r: FeedbackRow) => string[] | null): string {
  const perCard = new Map<string, Counts>();
  const perTenant = new Map<string, Counts>();
  const perType = new Map<string, Counts>();
  for (const r of rows) {
    add(perCard, `${r.digestDate} | ${r.tenant} | ${r.symbol}`, r.vote);
    add(perTenant, r.tenant, r.vote);
    for (const t of typesOf(r) ?? ['(types not recorded)']) add(perType, t, r.vote);
  }
  const table = (title: string, head: string, m: Map<string, Counts>) =>
    [`## ${title}`, '', `| ${head} | Y | N |`, `|${'---|'.repeat(head.split('|').length + 2)}`,
      ...[...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, c]) => `| ${k} | ${c.y} | ${c.n} |`), ''].join('\n');
  return [`# Card feedback (D120): ${rows.length} vote(s)`, '',
    table('Per card', 'date | tenant | symbol', perCard),
    table('Per tenant', 'tenant', perTenant),
    table('Per signal type (scoring signals of the voted cards)', 'signal type', perType)].join('\n');
}

/** The report from the repo: each vote's card types from its digest row (D119 list). */
export async function feedbackReportFrom(repo: FeedbackRepo): Promise<string> {
  const rows = await repo.all();
  const byDate = new Map<string, DigestCards>();
  for (const d of new Set(rows.map((r) => r.digestDate))) byDate.set(d, await repo.digestCards(d));
  return feedbackReport(rows, (r) => byDate.get(r.digestDate)?.get(r.tenant)?.find((c) => c.symbol === r.symbol)?.types ?? null);
}
