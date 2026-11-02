import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { buildDigest, type SignalRow } from '../digest/build.ts';
import { type ClientPromptSpec, loadClientPrompt } from '../llm/client-prompt.ts';
import type { PromptSpec } from '../llm/types.ts';
import { type ClientCardSection, type DigestFooter, DigestJSON } from '../digest/digest-json.ts';

// B-26 (spec §8 Tenancy, Cache): tenants from config/tenants.yaml. Core analyses are keyed with scope 'core' and shared by
// every tenant (D10/D16): discovery and analysis run once over the union of the tenants' watchlists; only the digest is
// per tenant.

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const DEFAULT_PATH = resolve(REPO_ROOT, 'config/tenants.yaml');

const TenantSpec = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).refine((id) => id !== 'core', { message: '"core" is the shared analysis scope, not a tenant id' }),
  name: z.string().min(1),
  /** A watchlist CSV (header with an `isin` column; `#` lines are comments), relative to the repo root. */
  watchlist: z.string().min(1),
  /** Addresses are personal data: keep them in .env (B-17 reads them), never in this file. */
  delivery: z.strictObject({ email: z.array(z.email()).default([]), slack_webhook: z.url().optional() }).default({ email: [] }),
  formats: z.array(z.enum(['email_html', 'xlsx', 'markdown', 'pptx', 'slack'])).min(1).default(['email_html']),
  model_policy: z.string().optional(),
  /** B-27: active client prompt files (tenants/<id>/prompts/*.yaml), relative to the repo root. `ce prompt test` needs none. */
  prompts: z.array(z.string().min(1)).default([]),
});
const TenantsFile = z.strictObject({ tenants: z.array(TenantSpec).min(1) });

export type Tenant = z.infer<typeof TenantSpec> & { watchlistPath: string; promptPaths: string[] };

/** config/tenants.yaml (or `path`); watchlist paths resolve against the repo root, or the file's folder for another file. */
export function loadTenants(path = DEFAULT_PATH): Tenant[] {
  const r = TenantsFile.safeParse(parse(readFileSync(path, 'utf8')));
  if (!r.success) throw new Error(`${path}: ${z.prettifyError(r.error)}`);
  const ids = r.data.tenants.map((t) => t.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`${path}: duplicate tenant id "${dup}"`);
  const base = path === DEFAULT_PATH ? REPO_ROOT : dirname(path);
  return r.data.tenants.map((t) => ({ ...t, watchlistPath: resolve(base, t.watchlist), promptPaths: t.prompts.map((p) => resolve(base, p)) }));
}

/** The ISINs of a watchlist CSV, in file order; either column order (config/watchlist.csv, config/watchlists/*.csv). */
export function readWatchlistIsins(csvPath: string): string[] {
  const lines = readFileSync(csvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '' && !l.startsWith('#'));
  const col = lines[0]?.split(',').indexOf('isin') ?? -1;
  if (col < 0) throw new Error(`${csvPath}: no isin column in the header`);
  return lines.slice(1).map((l) => l.split(',')[col]!.trim());
}

export interface StockKey {
  id: number;
  isin: string;
  nseSymbol: string | null;
  bseCode: string | null;
}
export type ResolvedTenant = Tenant & { stockIds: number[] };

/** Map each tenant's watchlist to stock rows; an ISIN with no row is listed (run `ce watchlist import` for it first). */
export function resolveTenants(tenants: Tenant[], stocks: StockKey[]): { tenants: ResolvedTenant[]; missing: { tenantId: string; isin: string }[] } {
  const byIsin = new Map(stocks.map((s) => [s.isin, s.id]));
  const missing: { tenantId: string; isin: string }[] = [];
  const resolved = tenants.map((t) => {
    const stockIds: number[] = [];
    for (const isin of readWatchlistIsins(t.watchlistPath)) {
      const id = byIsin.get(isin);
      if (id === undefined) missing.push({ tenantId: t.id, isin });
      else stockIds.push(id);
    }
    return { ...t, stockIds };
  });
  return { tenants: resolved, missing };
}

/**
 * D122 (2)(6): a tenant's footer: the stale list and the discovered count of its own stocks only (the email, the log line
 * and the digest row all read this). Without a per-stock map (older callers) the discovered count stays as given.
 */
export function tenantFooter(f: DigestFooter, mine: Set<string>): DigestFooter {
  const { discoveredBySymbol, ...rest } = f;
  const discovered = discoveredBySymbol ? Object.entries(discoveredBySymbol).reduce((n, [sym, k]) => n + (mine.has(sym) ? k : 0), 0) : f.discovered;
  return { ...rest, discovered, staleStocks: f.staleStocks.filter((s) => mine.has(s.symbol)) };
}

/** The stocks discovery and core analysis cover: the union of the tenants' watchlists. */
export const coreWatchlist = (tenants: Pick<ResolvedTenant, 'stockIds'>[]): Set<number> => new Set(tenants.flatMap((t) => t.stockIds));

const symbolOf = (s: StockKey) => s.nseSymbol ?? s.bseCode ?? s.isin; // as the digest loader labels a stock

/**
 * One digest per tenant from the shared signals: only the tenant's stocks, in cards, overflow and the stale-stock footer.
 * B-27: `client` holds each tenant's client-layer sections by stock symbol; they go on that tenant's cards only. D67 (3):
 * a stock without a card gets them in `checklistUpdates`, in the tenant's watchlist order (`isins`, else stock ids).
 */
export function buildTenantDigests(o: {
  tenants: (Pick<ResolvedTenant, 'id' | 'stockIds'> & { isins?: string[] })[];
  stocks: StockKey[];
  forDate: string;
  now: Date;
  signals: SignalRow[];
  footer: DigestFooter;
  maxCards: number;
  cardThreshold: number;
  client?: Map<string, Map<string, ClientCardSection[]>>;
}): { tenantId: string; digest: DigestJSON }[] {
  const byId = new Map(o.stocks.map((s) => [s.id, s]));
  const idBySymbol = new Map(o.stocks.map((s) => [symbolOf(s), s.id]));
  const stockIdOf = (sym: string) => idBySymbol.get(sym) ?? Number.MAX_SAFE_INTEGER;
  return o.tenants.map((t) => {
    const mine = new Set(t.stockIds.map((id) => symbolOf(byId.get(id)!)));
    const footer = tenantFooter(o.footer, mine);
    const signals = o.signals.filter((s) => mine.has(s.stock.symbol));
    const digest = buildDigest({ forDate: o.forDate, now: o.now, signals, footer, maxCards: o.maxCards, cardThreshold: o.cardThreshold });
    const sections = o.client?.get(t.id);
    if (!sections) return { tenantId: t.id, digest };
    const cards = digest.cards.map((c) => (sections.get(c.stock.symbol)?.length ? { ...c, client: sections.get(c.stock.symbol)! } : c));
    const carded = new Set(cards.map((c) => c.stock.symbol));
    const byIsin = new Map(o.stocks.map((s) => [s.isin, s]));
    const order = (t.isins ?? []).flatMap((isin) => (byIsin.has(isin) ? [symbolOf(byIsin.get(isin)!)] : []));
    const rank = (sym: string) => (order.includes(sym) ? order.indexOf(sym) : order.length);
    const checklistUpdates = [...sections].filter(([sym, s]) => s.length && mine.has(sym) && !carded.has(sym))
      .sort(([a], [b]) => rank(a) - rank(b) || stockIdOf(a) - stockIdOf(b))
      .map(([symbol, s]) => ({ symbol, sections: s }));
    return { tenantId: t.id, digest: DigestJSON.parse({ ...digest, cards, ...(checklistUpdates.length && { checklistUpdates }) }) };
  });
}

/** B-27: each tenant's active client prompts (tenants.yaml `prompts`), checked against the core prompts they extend. */
export function loadTenantClients(tenants: Pick<Tenant, 'id' | 'promptPaths'>[], cores: PromptSpec[]): Map<string, ClientPromptSpec[]> {
  return new Map(tenants.map((t) => [t.id, t.promptPaths.map((p) => loadClientPrompt(p, cores))]));
}
