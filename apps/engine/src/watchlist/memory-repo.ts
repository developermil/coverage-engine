import type { StockIds } from './ids.ts';
import type { StockRepo, StockRow } from './watchlist.ts';

/** In-memory StockRepo for tests. */
export class MemoryStockRepo implements StockRepo {
  private rows: StockRow[] = [];

  async findByIsin(isin: string) {
    return this.rows.find((r) => r.isin === isin) ?? null;
  }
  async findByNse(nseSymbol: string) {
    return this.rows.find((r) => r.nseSymbol === nseSymbol) ?? null;
  }
  async findByBse(bseCode: string) {
    return this.rows.find((r) => r.bseCode === bseCode) ?? null;
  }
  async insert(ids: StockIds) {
    const row = { ...ids, id: this.rows.length + 1, active: true };
    this.rows.push(row);
    return row;
  }
  async setActive(id: number, active: boolean) {
    const row = this.rows.find((r) => r.id === id);
    if (row) row.active = active;
  }
  async setSector(id: number, sector: string) {
    const row = this.rows.find((r) => r.id === id);
    if (row) row.sector = sector;
  }
  async listActive() {
    return this.rows.filter((r) => r.active).sort((a, b) => a.nseSymbol.localeCompare(b.nseSymbol));
  }
}
