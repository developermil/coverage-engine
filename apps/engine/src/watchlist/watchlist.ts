import { type StockIds, validateIds } from './ids.ts';

export interface StockRow extends Omit<StockIds, 'sector'> {
  id: number;
  active: boolean;
  sector?: string | null;
}

export interface StockRepo {
  findByIsin(isin: string): Promise<StockRow | null>;
  findByNse(nseSymbol: string): Promise<StockRow | null>;
  findByBse(bseCode: string): Promise<StockRow | null>;
  insert(ids: StockIds): Promise<StockRow>;
  setActive(id: number, active: boolean): Promise<void>;
  setSector(id: number, sector: string): Promise<void>;
  listActive(): Promise<StockRow[]>;
}

export class WatchlistError extends Error {}

/** The watchlist is the set of active rows in the stock master (§3 `stock`). */
export class Watchlist {
  private readonly repo: StockRepo;

  constructor(repo: StockRepo) {
    this.repo = repo;
  }

  async add(ids: StockIds): Promise<StockRow> {
    const problem = validateIds(ids);
    if (problem) throw new WatchlistError(problem);
    const existing = await this.checkConflicts(ids);
    if (existing?.active) throw new WatchlistError(`${ids.isin} (${ids.nseSymbol}) is already on the watchlist`);
    if (existing) {
      await this.repo.setActive(existing.id, true);
      return { ...existing, active: true };
    }
    return this.repo.insert(ids);
  }

  async rm(key: string): Promise<StockRow> {
    const stock = (await this.repo.findByIsin(key)) ?? (await this.repo.findByNse(key)) ?? (await this.repo.findByBse(key));
    if (!stock?.active) throw new WatchlistError(`${key} is not on the watchlist`);
    await this.repo.setActive(stock.id, false);
    return { ...stock, active: false };
  }

  list(): Promise<StockRow[]> {
    return this.repo.listActive();
  }

  /** Idempotent bulk add: rows already active are counted as unchanged. */
  async load(rows: StockIds[]): Promise<{ added: number; unchanged: number }> {
    let added = 0;
    let unchanged = 0;
    for (const ids of rows) {
      const existing = await this.checkConflicts(ids);
      if (existing?.active) unchanged++;
      else {
        await this.add(ids);
        added++;
      }
      if (existing && ids.sector && existing.sector !== ids.sector) await this.repo.setSector(existing.id, ids.sector);
    }
    return { added, unchanged };
  }

  /** Sets stock.sector from the CSV industry on rows already stored (matched by ISIN); inserts nothing, sends nothing. */
  async setSectors(rows: StockIds[]): Promise<{ updated: number; unchanged: number; missing: number }> {
    const n = { updated: 0, unchanged: 0, missing: 0 };
    for (const ids of rows) {
      const stock = await this.repo.findByIsin(ids.isin);
      if (!stock) n.missing++;
      else if (!ids.sector || stock.sector === ids.sector) n.unchanged++;
      else {
        await this.repo.setSector(stock.id, ids.sector);
        n.updated++;
      }
    }
    return n;
  }

  /** Returns the row with this ISIN, or throws if the NSE symbol/BSE code belongs to another ISIN. */
  private async checkConflicts(ids: StockIds): Promise<StockRow | null> {
    const byNse = ids.nseSymbol ? await this.repo.findByNse(ids.nseSymbol) : null; // '' = BSE-only, stored as NULL
    if (byNse && byNse.isin !== ids.isin) {
      throw new WatchlistError(`NSE symbol ${ids.nseSymbol} is already mapped to ${byNse.isin}, not ${ids.isin}`);
    }
    const byBse = await this.repo.findByBse(ids.bseCode);
    if (byBse && byBse.isin !== ids.isin) {
      throw new WatchlistError(`BSE code ${ids.bseCode} is already mapped to ${byBse.isin}, not ${ids.isin}`);
    }
    const byIsin = await this.repo.findByIsin(ids.isin);
    if (byIsin && (byIsin.nseSymbol !== ids.nseSymbol || byIsin.bseCode !== ids.bseCode)) {
      throw new WatchlistError(`${ids.isin} is stored as ${byIsin.nseSymbol}/${byIsin.bseCode}, not ${ids.nseSymbol}/${ids.bseCode}`);
    }
    return byIsin;
  }
}
