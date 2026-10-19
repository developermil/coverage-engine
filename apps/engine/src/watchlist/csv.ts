import { type StockIds, validateIds } from './ids.ts';

const HEADER = 'nse_symbol,bse_code,isin,name';

// Names may contain commas only if they are the last column, so split into at most 4 fields.
export function parseWatchlistCsv(text: string): StockIds[] {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== HEADER) throw new Error(`watchlist CSV: header must be "${HEADER}"`);
  const rows: StockIds[] = [];
  const seen = new Set<string>();
  lines.slice(1).forEach((raw, i) => {
    const line = raw.trim();
    const lineNo = i + 2;
    if (!line || line.startsWith('#')) return;
    const [nseSymbol = '', bseCode = '', isin = '', ...rest] = line.split(',').map((f) => f.trim());
    const ids = { nseSymbol, bseCode, isin, name: rest.join(',').trim() };
    const problem = validateIds(ids);
    if (problem) throw new Error(`watchlist CSV line ${lineNo}: ${problem}`);
    for (const key of [`nse:${nseSymbol}`, `bse:${bseCode}`, `isin:${isin}`]) {
      if (seen.has(key)) throw new Error(`watchlist CSV line ${lineNo}: duplicate ${key}`);
      seen.add(key);
    }
    rows.push(ids);
  });
  return rows;
}
