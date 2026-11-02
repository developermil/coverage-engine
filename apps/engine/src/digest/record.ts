import type { PrismaClient } from '@ce/db';
import type { DigestFooter, DigestJSON } from './digest-json.ts';
import { scoringSignals } from './repeats.ts';

type Db = Pick<PrismaClient, 'digest'>;

/** D109: what the `digest` row of a date keeps: cards summed over tenants, per-tenant counts and the footer counts (no lists). */
export function digestRow(digests: { tenantId: string | null; digest: DigestJSON }[], footer: DigestFooter) {
  return {
    nCards: digests.reduce((n, d) => n + d.digest.cards.length, 0),
    footer: {
      // D119 / D120: `list` = each card's symbol, score, first-shown date and scoring signal types (the next day's repeat check, feedback import)
      tenants: Object.fromEntries(digests.map((d) => [d.tenantId ?? '-', {
        cards: d.digest.cards.length, staleStocks: d.digest.footer.staleStocks.length, discovered: d.digest.footer.discovered, checklistUpdates: d.digest.checklistUpdates?.length ?? 0, overflow: d.digest.overflow.length,
        list: d.digest.cards.map((c) => ({ symbol: c.stock.symbol, score: c.score, firstShown: c.firstShown ?? null, types: scoringSignals(c).map((s) => s.ruleId) })),
      }])),
      discovered: footer.discovered,
      analysed: footer.analysed,
      failed: footer.failed.length,
      needsOcr: footer.needsOcr.length,
      linkOnly: footer.linkOnly?.length ?? 0,
      sourcesUnreachable: footer.sourcesUnreachable.length,
      // D122 (6): with tenants, the stocks stale on some tenant's watchlist (what readers see); without, the loader's list
      staleStocks: digests.some((d) => d.tenantId) ? new Set(digests.flatMap((d) => d.digest.footer.staleStocks.map((s) => s.symbol))).size : footer.staleStocks.length,
      backlog: footer.backlog,
      spendInr: footer.spendInr,
      capInr: footer.capInr,
      bse: footer.bse ? { api: footer.bse.api, apiCap: footer.bse.apiCap, www: footer.bse.www, wwwCap: footer.bse.wwwCap, paused: footer.bse.paused } : null,
    },
  };
}

/** D109: writes the counts on the date's row (created if missing); sent_email_at is left to the send claim (B-17). */
export async function recordDigest(db: Db, forDate: string, row: ReturnType<typeof digestRow>): Promise<void> {
  const date = new Date(`${forDate}T00:00:00Z`);
  await db.digest.upsert({ where: { forDate: date }, create: { forDate: date, ...row }, update: row });
}
