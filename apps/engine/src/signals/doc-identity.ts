/** The codes a document is stored under (stock row). */
export interface StockIdentity {
  nseSymbol: string | null;
  bseCode: string | null;
  isin: string;
}

export interface PageIds {
  bseCodes: string[];
  nseSymbols: string[];
  isins: string[];
}

// The code may sit on the line after "Code:" (KOTAKBANK prints "BSE Scrip\nCode:\n500247, …").
const BSE_CODE = /\b(?:scrip|security|bse)\s*(?:code|id)\b[^0-9\n]{0,20}(?:\n\s*)?(\d{6})\b/gi;
const NSE_SYMBOL = /\b(?:nse\s+)?symbol\s*[:\-–]\s*([A-Z][A-Z0-9&-]{1,19})\b/gi;
/** NSE series printed after the symbol (`UNIONBANK-EQ`); only these two-letter series are stripped, so `BAJAJ-AUTO` stays. */
const SERIES = /-(?:EQ|BE|BZ|BL|SM|ST|IL|IT|GB|RL)$/;
const ISIN = /\b(IN[A-Z0-9]{9}\d)\b/g;
/** ISIN issuer part (country + issuer code): equity, NCD and CP ISINs of one company share it. */
const issuer = (isin: string) => isin.slice(0, 7);
const uniq = (xs: string[]) => [...new Set(xs)];

/**
 * An Indian company's ISIN (equity, NCD, CP): `INE` + 8 alphanumerics + the ISO 6166 check digit (letters become 10–35,
 * then Luhn over the digit string including the check digit). SEBI registration numbers have the same 12-char shape
 * (INZ000161534, INH000000164) but are not INE, and only 1 in 10 of them passes the check digit by chance.
 */
export function isCompanyIsin(isin: string): boolean {
  if (!/^INE[A-Z0-9]{8}\d$/.test(isin)) return false;
  const digits = [...isin].map((c) => (c >= 'A' ? String(c.charCodeAt(0) - 55) : c)).join('');
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

/** The scrip codes, NSE symbols and ISINs printed on a filing's first page (the letter's addressee block). */
export function firstPageIds(page1: string): PageIds {
  return {
    bseCodes: uniq([...page1.matchAll(BSE_CODE)].map((m) => m[1]!)),
    nseSymbols: uniq([...page1.matchAll(NSE_SYMBOL)].map((m) => m[1]!.replace(SERIES, '')).filter((x) => x === x.toUpperCase())), // symbols are upper case
    isins: uniq([...page1.matchAll(ISIN)].map((m) => m[1]!)).filter(isCompanyIsin),
  };
}

/**
 * D72: a document whose first page prints identifiers of another company. For each kind printed on page 1 (and known for the
 * stock), at least one must be the stock's; a page with none passes (deck covers, image letterheads). The file name is not
 * read: NSE archive names carry the uploader's prefix (e.g. `Mathew_…` for Shriram Finance), not the company.
 */
export function stockMismatch(page1: string, stock: StockIdentity): string | null {
  const ids = firstPageIds(page1);
  const bad: string[] = [];
  if (stock.bseCode && ids.bseCodes.length && !ids.bseCodes.includes(stock.bseCode)) bad.push(`BSE ${ids.bseCodes.join('/')} (stock ${stock.bseCode})`);
  if (stock.nseSymbol && ids.nseSymbols.length && !ids.nseSymbols.includes(stock.nseSymbol)) bad.push(`NSE ${ids.nseSymbols.join('/')} (stock ${stock.nseSymbol})`);
  if (ids.isins.length && !ids.isins.some((i) => issuer(i) === issuer(stock.isin))) bad.push(`ISIN ${ids.isins.join('/')} (stock ${stock.isin})`);
  return bad.length ? `stock_mismatch: page 1 has ${bad.join('; ')}` : null;
}
