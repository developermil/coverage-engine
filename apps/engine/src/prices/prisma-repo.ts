import type { PrismaClient } from '@ce/db';
import type { PriceRepo, PriceRow } from './repo.ts';

type Db = Pick<PrismaClient, 'priceDaily'>;

export class PrismaPriceRepo implements PriceRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async insertPrices(rows: PriceRow[]): Promise<number> {
    const data = rows.map((r) => ({ stockId: r.stockId, date: r.date, close: String(r.close), volume: BigInt(r.volume), prevClose: r.prevClose == null ? null : String(r.prevClose), source: r.source ?? 'bse' }));
    return (await this.db.priceDaily.createMany({ data, skipDuplicates: true })).count;
  }

  async getPrice(stockId: number, date: Date): Promise<PriceRow | undefined> {
    const r = await this.db.priceDaily.findUnique({ where: { stockId_date: { stockId, date } } });
    return r ? { stockId: r.stockId, date: r.date, close: Number(r.close), volume: Number(r.volume), prevClose: r.prevClose == null ? null : Number(r.prevClose), source: r.source as 'nse' | 'bse' } : undefined;
  }

  countOn(date: Date): Promise<number> {
    return this.db.priceDaily.count({ where: { date } });
  }
}
