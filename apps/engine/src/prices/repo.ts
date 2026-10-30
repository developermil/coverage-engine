/** One `price_daily` row (§3); primary key (stock_id, date). */
export interface PriceRow {
  stockId: number;
  date: Date; // UTC midnight of the trade date
  close: number;
  volume: number;
  /** D115: the previous close the exchange file gives (NSE only; null from BSE or before D115). */
  prevClose?: number | null;
  /** D115: which exchange file the row came from (rows before D115 are 'bse'). */
  source?: 'nse' | 'bse';
}

export interface PriceRepo {
  /** Inserts rows whose (stockId, date) is new; existing rows are left alone. Returns the number inserted. */
  insertPrices(rows: PriceRow[]): Promise<number>;
  getPrice(stockId: number, date: Date): Promise<PriceRow | undefined>;
  /** Rows stored for a trade date (any stock, any source). */
  countOn(date: Date): Promise<number>;
}
