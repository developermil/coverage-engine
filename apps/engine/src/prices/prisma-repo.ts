import type { PrismaClient } from '@ce/db';
import type { PriceRepo, PriceRow } from './repo.ts';

type Db = Pick<PrismaClient, 'priceDaily'>;

export class PrismaPriceRepo implements PriceRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async insertPrices(rows: PriceRow[]): Promise<number> {
    const data = rows.map((r) => ({ stockId: r.stockId, date: r.date, close: String(r.close), volume: BigInt(r.volume) }));
    return (await this.db.priceDaily.createMany({ data, skipDuplicates: true })).count;
  }

  async getPrice(stockId: number, date: Date): Promise<PriceRow | undefined> {
    const r = await this.db.priceDaily.findUnique({ where: { stockId_date: { stockId, date } } });
    return r ? { stockId: r.stockId, date: r.date, close: Number(r.close), volume: Number(r.volume) } : undefined;
  }
}
