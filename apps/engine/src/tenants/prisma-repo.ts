import type { PrismaClient } from '@ce/db';
import type { ResolvedTenant, StockKey } from './tenants.ts';

type Db = Pick<PrismaClient, 'tenant' | 'tenantWatchlist' | 'tenantPrompt' | 'stock' | '$transaction'>;

/** B-26: tenant rows on Postgres. config/tenants.yaml is the source; `sync` makes the tables match it. */
export class PrismaTenantRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async stocks(): Promise<StockKey[]> {
    return this.db.stock.findMany({ select: { id: true, isin: true, nseSymbol: true, bseCode: true }, orderBy: { id: 'asc' } });
  }

  /** Upsert each tenant, replace its watchlist and active client prompt rows (B-27), and delete tenants no longer in the file. */
  async sync(tenants: ResolvedTenant[], prompts: { tenantId: string; promptId: string; version: number; yaml: string }[] = []): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await tx.tenant.deleteMany({ where: { id: { notIn: tenants.map((t) => t.id) } } });
      for (const t of tenants) {
        const data = { name: t.name, delivery: t.delivery, formats: t.formats, modelPolicy: t.model_policy ?? null };
        await tx.tenant.upsert({ where: { id: t.id }, create: { id: t.id, ...data }, update: data });
        await tx.tenantWatchlist.deleteMany({ where: { tenantId: t.id } });
        await tx.tenantWatchlist.createMany({ data: t.stockIds.map((stockId) => ({ tenantId: t.id, stockId })) });
        await tx.tenantPrompt.deleteMany({ where: { tenantId: t.id } });
        await tx.tenantPrompt.createMany({ data: prompts.filter((p) => p.tenantId === t.id).map((p) => ({ ...p, layer: 'client' as const })) });
      }
    });
  }

  /** The tenants as stored (id + stock ids), for per-tenant digests; empty before the first sync. */
  async load(): Promise<Pick<ResolvedTenant, 'id' | 'stockIds'>[]> {
    const rows = await this.db.tenant.findMany({ include: { watchlist: { select: { stockId: true } } }, orderBy: { id: 'asc' } });
    return rows.map((t) => ({ id: t.id, stockIds: t.watchlist.map((w) => w.stockId).sort((a, b) => a - b) }));
  }
}
