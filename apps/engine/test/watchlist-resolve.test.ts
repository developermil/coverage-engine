import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseBhavcopy } from '../src/sources/bse.ts';
import { resolveFromBse } from '../src/watchlist/resolve.ts';
import { WatchlistError } from '../src/watchlist/watchlist.ts';

const master = parseBhavcopy(readFileSync(new URL('./fixtures/bse/bhavcopy-20261019.csv', import.meta.url), 'utf8'));

describe('watchlist add: BSE code -> ISIN + name from the bhavcopy (B-03)', () => {
  it('fills ISIN and name from BSE when only NSE symbol + BSE code are given', () => {
    expect(resolveFromBse({ nseSymbol: 'INFY', bseCode: '500209' }, master)).toEqual({
      nseSymbol: 'INFY', bseCode: '500209', isin: 'INE009A01021', name: 'INFOSYS LTD.',
    });
  });

  it('keeps a given name and accepts a given ISIN that matches BSE', () => {
    expect(resolveFromBse({ nseSymbol: 'INFY', bseCode: '500209', isin: 'INE009A01021', name: 'Infosys Limited' }, master).name).toBe(
      'Infosys Limited',
    );
  });

  it('rejects a given ISIN that BSE maps to another code', () => {
    expect(() => resolveFromBse({ nseSymbol: 'INFY', bseCode: '500209', isin: 'INE467B01029' }, master)).toThrow(
      /BSE 500209 is INE009A01021, not INE467B01029/,
    );
  });

  it('stops when BSE has no ISIN for the code (no guess)', () => {
    expect(() => resolveFromBse({ nseSymbol: 'TCS', bseCode: '532540' }, master)).toThrow(WatchlistError);
    expect(() => resolveFromBse({ nseSymbol: 'TCS', bseCode: '532540' }, master)).toThrow(/no ISIN for BSE code 532540/);
  });
});
