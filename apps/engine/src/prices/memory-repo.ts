import type { PriceRepo, PriceRow } from './repo.ts';

const key = (stockId: number, date: Date) => `${stockId}|${date.toISOString()}`;

/** In-memory PriceRepo for tests. */
export class MemoryPriceRepo implements PriceRepo {
  readonly rows: PriceRow[] = [];

  async insertPrices(rows: PriceRow[]): Promise<number> {
    let n = 0;
    for (const row of rows) {
      if (this.rows.some((r) => key(r.stockId, r.date) === key(row.stockId, row.date))) continue;
      this.rows.push({ ...row });
      n++;
    }
    return n;
  }

  async countOn(date: Date): Promise<number> {
    return this.rows.filter((r) => r.date.getTime() === date.getTime()).length;
  }

  async getPrice(stockId: number, date: Date): Promise<PriceRow | undefined> {
    const r = this.rows.find((x) => key(x.stockId, x.date) === key(stockId, date));
    return r && { ...r };
  }
}
