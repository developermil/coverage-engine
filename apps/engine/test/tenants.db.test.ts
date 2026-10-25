import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaTenantRepo } from '../src/tenants/prisma-repo.ts';
import { loadTenants, resolveTenants } from '../src/tenants/tenants.ts';

// `pnpm test:db` only (B-26): `ce tenants sync` makes the tenant tables match config; a re-sync replaces, never duplicates.
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE tenant, tenant_watchlist, tenant_prompt, stock RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('tenant tables (B-26)', () => {
  it('sync writes 2 tenants and their watchlists; a re-sync with one tenant removed leaves exactly the file', async () => {
    for (let i = 1; i <= 4; i++) await db.stock.create({ data: { isin: `INE00000${i}01`, name: `S${i}`, nseSymbol: `S${i}`, bseCode: `50000${i}` } });
    const dir = mkdtempSync(join(tmpdir(), 'ce-tenants-db-'));
    writeFileSync(join(dir, 'a.csv'), 'isin\nINE00000101\nINE00000201\nINE00000301\n');
    writeFileSync(join(dir, 'b.csv'), 'isin\nINE00000201\nINE00000401\n');
    writeFileSync(join(dir, 'two.yaml'), 'tenants:\n  - { id: a, name: A, watchlist: a.csv }\n  - { id: b, name: B, watchlist: b.csv }\n');
    writeFileSync(join(dir, 'one.yaml'), 'tenants:\n  - { id: b, name: B2, watchlist: b.csv }\n');
    const repo = new PrismaTenantRepo(db);

    for (let n = 0; n < 2; n++) await repo.sync(resolveTenants(loadTenants(join(dir, 'two.yaml')), await repo.stocks()).tenants);
    expect(await repo.load()).toEqual([{ id: 'a', stockIds: [1, 2, 3] }, { id: 'b', stockIds: [2, 4] }]);
    expect(await db.tenantWatchlist.count()).toBe(5);

    await repo.sync(resolveTenants(loadTenants(join(dir, 'one.yaml')), await repo.stocks()).tenants);
    expect(await repo.load()).toEqual([{ id: 'b', stockIds: [2, 4] }]);
    expect((await db.tenant.findUnique({ where: { id: 'b' } }))?.name).toBe('B2');
    expect(await db.tenantWatchlist.count()).toBe(2);
  });
});
