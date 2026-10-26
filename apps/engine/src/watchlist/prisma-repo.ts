import type { PrismaClient } from '@ce/db';
import type { StockIds } from './ids.ts';
import type { StockRepo, StockRow } from './watchlist.ts';

type Db = Pick<PrismaClient, 'stock'>;

interface DbStock {
  id: number;
  nseSymbol: string | null;
  bseCode: string | null;
  isin: string;
  name: string;
  sector: string | null;
  active: boolean;
}

// The schema allows NULL exchange ids; a BSE-only listing (no NSE symbol) is stored as NULL and read back as ''.
const toRow = (s: DbStock | null): StockRow | null =>
  s && { id: s.id, nseSymbol: s.nseSymbol ?? '', bseCode: s.bseCode ?? '', isin: s.isin, name: s.name, sector: s.sector, active: s.active };

export class PrismaStockRepo implements StockRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async findByIsin(isin: string) {
    return toRow(await this.db.stock.findUnique({ where: { isin } }));
  }
  async findByNse(nseSymbol: string) {
    return toRow(await this.db.stock.findUnique({ where: { nseSymbol } }));
  }
  async findByBse(bseCode: string) {
    return toRow(await this.db.stock.findUnique({ where: { bseCode } }));
  }
  async insert(ids: StockIds) {
    return toRow(await this.db.stock.create({ data: { ...ids, nseSymbol: ids.nseSymbol || null } })) as StockRow;
  }
  async setActive(id: number, active: boolean) {
    await this.db.stock.update({ where: { id }, data: { active } });
  }
  async setSector(id: number, sector: string) {
    await this.db.stock.update({ where: { id }, data: { sector } });
  }
  async listActive() {
    const rows = await this.db.stock.findMany({ where: { active: true }, orderBy: { nseSymbol: 'asc' } });
    return rows.map((r) => toRow(r) as StockRow);
  }
}
