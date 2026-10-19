import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseWatchlistCsv } from '../src/watchlist/csv.ts';
import { isValidIsin } from '../src/watchlist/ids.ts';
import { MemoryStockRepo } from '../src/watchlist/memory-repo.ts';
import { Watchlist, WatchlistError } from '../src/watchlist/watchlist.ts';

const INFY = { nseSymbol: 'INFY', bseCode: '500209', isin: 'INE009A01021', name: 'Infosys Limited' };
const TCS = { nseSymbol: 'TCS', bseCode: '532540', isin: 'INE467B01029', name: 'Tata Consultancy Services Limited' };

describe('watchlist add/rm/duplicate (B-02)', () => {
  let wl: Watchlist;
  beforeEach(() => {
    wl = new Watchlist(new MemoryStockRepo());
  });

  it('adds a stock and lists it', async () => {
    await wl.add(INFY);
    expect((await wl.list()).map((s) => s.isin)).toEqual(['INE009A01021']);
  });

  it('rejects adding the same ISIN twice', async () => {
    await wl.add(INFY);
    await expect(wl.add(INFY)).rejects.toThrow(/already on the watchlist/);
  });

  it('rejects an NSE symbol or BSE code already mapped to a different ISIN', async () => {
    await wl.add(INFY);
    await expect(wl.add({ ...TCS, nseSymbol: 'INFY' })).rejects.toThrow(/NSE symbol INFY .* INE009A01021/);
    await expect(wl.add({ ...TCS, bseCode: '500209' })).rejects.toThrow(/BSE code 500209 .* INE009A01021/);
  });

  it('removes by NSE symbol, BSE code or ISIN', async () => {
    await wl.add(INFY);
    await wl.add(TCS);
    await wl.rm('INFY');
    await wl.rm('532540');
    expect(await wl.list()).toEqual([]);
  });

  it('rejects removing a stock that is not on the watchlist', async () => {
    await expect(wl.rm('INFY')).rejects.toBeInstanceOf(WatchlistError);
    await wl.add(INFY);
    await wl.rm('INFY');
    await expect(wl.rm('INFY')).rejects.toThrow(/not on the watchlist/);
  });

  it('re-adding a removed stock reactivates it instead of duplicating', async () => {
    await wl.add(INFY);
    await wl.rm('INFY');
    await wl.add(INFY);
    expect(await wl.list()).toHaveLength(1);
  });

  it('loading the same CSV twice adds rows once', async () => {
    const rows = [INFY, TCS];
    expect(await wl.load(rows)).toEqual({ added: 2, unchanged: 0 });
    expect(await wl.load(rows)).toEqual({ added: 0, unchanged: 2 });
    expect(await wl.list()).toHaveLength(2);
  });
});

describe('identifier validation', () => {
  it('checks the ISIN check digit', () => {
    expect(isValidIsin('INE009A01021')).toBe(true);
    expect(isValidIsin('INE009A01022')).toBe(false);
    expect(isValidIsin('INE009A0102')).toBe(false);
  });

  it('rejects bad rows and duplicate rows in the CSV', () => {
    const header = 'nse_symbol,bse_code,isin,name';
    expect(() => parseWatchlistCsv(`${header}\nINFY,500209,INE009A01022,Infosys Limited`)).toThrow(/line 2: invalid ISIN/);
    expect(() => parseWatchlistCsv(`${header}\nINFY,50020,INE009A01021,Infosys Limited`)).toThrow(/line 2: invalid BSE code/);
    expect(() => parseWatchlistCsv(`${header}\nINFY,500209,INE009A01021,Infosys\nINFY,500209,INE009A01021,Infosys`)).toThrow(/line 3: duplicate/);
  });
});

describe('seed watchlist', () => {
  it('config/watchlist.csv has 20 valid, distinct stocks', () => {
    const text = readFileSync(new URL('../../../config/watchlist.csv', import.meta.url), 'utf8');
    const rows = parseWatchlistCsv(text);
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((r) => r.bseCode)).size).toBe(20);
  });
});
