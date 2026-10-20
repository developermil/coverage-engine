import type { BseMaster } from '../sources/bse.ts';
import type { StockIds } from './ids.ts';
import { WatchlistError } from './watchlist.ts';

export type AddInput = Pick<StockIds, 'nseSymbol' | 'bseCode'> & Partial<Pick<StockIds, 'isin' | 'name'>>;

/** BSE half of the lookup: BSE code -> ISIN + name from the bhavcopy. NSE symbol stays manual until B-19 (D15, D19). */
export function resolveFromBse(input: AddInput, master: BseMaster): StockIds {
  const bse = master.get(input.bseCode);
  if (!bse?.isin) throw new WatchlistError(`BSE has no ISIN for BSE code ${input.bseCode}; check the code (not guessing)`);
  if (input.isin && input.isin !== bse.isin) throw new WatchlistError(`BSE ${input.bseCode} is ${bse.isin}, not ${input.isin}`);
  return { nseSymbol: input.nseSymbol, bseCode: input.bseCode, isin: bse.isin, name: input.name || bse.name };
}
