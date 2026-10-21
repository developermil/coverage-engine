/** One `price_daily` row (§3); primary key (stock_id, date). */
export interface PriceRow {
  stockId: number;
  date: Date; // UTC midnight of the trade date
  close: number;
  volume: number;
}

export interface PriceRepo {
  /** Inserts rows whose (stockId, date) is new; existing rows are left alone. Returns the number inserted. */
  insertPrices(rows: PriceRow[]): Promise<number>;
  getPrice(stockId: number, date: Date): Promise<PriceRow | undefined>;
}
