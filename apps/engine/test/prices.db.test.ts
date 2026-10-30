import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaPriceRepo } from '../src/prices/prisma-repo.ts';

// `pnpm test:db` only (D115): price_daily keeps prev_close and the source file; old rows default to 'bse'.
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE price_daily');
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('price_daily on Postgres (D115)', () => {
  it('stores close, prev close, volume and source; counts a trade date; a re-insert adds 0', async () => {
    const stock = await db.stock.upsert({ where: { isin: 'INE115D01015' }, update: {}, create: { isin: 'INE115D01015', name: 'D115 Test', nseSymbol: 'DTEST', bseCode: '999115' } });
    const repo = new PrismaPriceRepo(db);
    const day = new Date('2026-10-30T00:00:00Z');
    const row = { stockId: stock.id, date: day, close: 100.5, prevClose: 99.25, volume: 10000, source: 'nse' as const };
    expect(await repo.insertPrices([row])).toBe(1);
    expect(await repo.insertPrices([{ ...row, close: 1, source: 'bse' }])).toBe(0);
    expect(await repo.getPrice(stock.id, day)).toEqual(row);
    expect(await repo.countOn(day)).toBe(1);
    expect(await repo.countOn(new Date('2026-10-29T00:00:00Z'))).toBe(0);
    await db.$executeRawUnsafe(`INSERT INTO price_daily (stock_id, date, close, volume) VALUES (${stock.id}, '2026-10-29', 98, 5)`);
    expect(await repo.getPrice(stock.id, new Date('2026-10-29T00:00:00Z'))).toMatchObject({ prevClose: null, source: 'bse' });
  });
});
