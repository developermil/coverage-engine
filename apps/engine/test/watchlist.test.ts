import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseAnalystCsv, parseWatchlistCsv } from '../src/watchlist/csv.ts';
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

describe('analyst watchlist import (B-31)', () => {
  const header = 'bse_code,nse_symbol,isin,name,industry';
  const NSDL = '544467,,INE301O01023,N S D L,Depositories  Clearing Houses and Other Intermediaries';

  it('reads the analyst column order and keeps the industry as the sector', () => {
    const rows = parseAnalystCsv(`${header}\n500180,HDFCBANK,INE040A01034,HDFC Bank,Private Sector Bank\n${NSDL}\n`);
    expect(rows).toEqual([
      { nseSymbol: 'HDFCBANK', bseCode: '500180', isin: 'INE040A01034', name: 'HDFC Bank', sector: 'Private Sector Bank' },
      { nseSymbol: '', bseCode: '544467', isin: 'INE301O01023', name: 'N S D L', sector: 'Depositories  Clearing Houses and Other Intermediaries' },
    ]);
  });

  it('stores the industry as stock.sector on import, and fills it on rows already loaded', async () => {
    const wl = new Watchlist(new MemoryStockRepo());
    await wl.add({ nseSymbol: 'HDFCBANK', bseCode: '500180', isin: 'INE040A01034', name: 'HDFC Bank' }); // loaded before, no sector
    const rows = parseAnalystCsv(`${header}\n500180,HDFCBANK,INE040A01034,HDFC Bank,Private Sector Bank\n${NSDL}\n`);
    expect(await wl.load(rows)).toEqual({ added: 1, unchanged: 1 });
    expect((await wl.list()).map((s) => [s.bseCode, s.sector])).toEqual([
      ['544467', 'Depositories  Clearing Houses and Other Intermediaries'],
      ['500180', 'Private Sector Bank'],
    ]);
  });

  it('setSectors fills the sectors of stored stocks by ISIN (no insert, no request) and counts what changed', async () => {
    const wl = new Watchlist(new MemoryStockRepo());
    await wl.add({ nseSymbol: 'HDFCBANK', bseCode: '500180', isin: 'INE040A01034', name: 'HDFC Bank' });
    const rows = parseAnalystCsv(`${header}\n500180,HDFCBANK,INE040A01034,HDFC Bank,Private Sector Bank\n${NSDL}\n`);
    expect(await wl.setSectors(rows)).toEqual({ updated: 1, unchanged: 0, missing: 1 });
    expect(await wl.setSectors(rows)).toEqual({ updated: 0, unchanged: 1, missing: 1 });
    expect((await wl.list()).map((s) => s.sector)).toEqual(['Private Sector Bank']);
  });

  it('rejects a wrong header, a bad ISIN and a duplicate BSE code', () => {
    expect(() => parseAnalystCsv('nse_symbol,bse_code,isin,name\n')).toThrow(/header must be/);
    expect(() => parseAnalystCsv(`${header}\n500180,HDFCBANK,INE040A01035,HDFC Bank,x`)).toThrow(/line 2: invalid ISIN/);
    expect(() => parseAnalystCsv(`${header}\n${NSDL}\n${NSDL}`)).toThrow(/line 3: duplicate bse:544467/);
  });

  it('a BSE-only stock (no NSE symbol) loads next to others without an NSE clash', async () => {
    const wl = new Watchlist(new MemoryStockRepo());
    const nsdl = { nseSymbol: '', bseCode: '544467', isin: 'INE301O01023', name: 'N S D L' };
    const cdsl = { nseSymbol: '', bseCode: '500000', isin: 'INE736A01011', name: 'Second BSE-only' };
    expect(await wl.load([INFY, nsdl, cdsl])).toEqual({ added: 3, unchanged: 0 });
    expect(await wl.load([INFY, nsdl, cdsl])).toEqual({ added: 0, unchanged: 3 });
  });
});
