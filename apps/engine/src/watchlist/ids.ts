export interface StockIds {
  nseSymbol: string;
  bseCode: string;
  isin: string;
  name: string;
  /** The analyst CSV's industry column (D52 routing); absent in config/watchlist.csv. */
  sector?: string;
}

const ISIN_SHAPE = /^IN[A-Z0-9]{9}\d$/;
export const BSE_CODE = /^\d{6}$/;
export const NSE_SYMBOL = /^[A-Z0-9][A-Z0-9&_-]{0,19}$/;

// ISO 6166: letters become 10..35, then Luhn over the digit string (check digit included).
export function isValidIsin(isin: string): boolean {
  if (!ISIN_SHAPE.test(isin)) return false;
  const digits = [...isin].map((c) => (c >= 'A' ? String(c.charCodeAt(0) - 55) : c)).join('');
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Returns a reason string when invalid, else null. An empty NSE symbol means a BSE-only listing (e.g. NSDL). */
export function validateIds(ids: StockIds): string | null {
  if (ids.nseSymbol !== '' && !NSE_SYMBOL.test(ids.nseSymbol)) return `invalid NSE symbol "${ids.nseSymbol}"`;
  if (!BSE_CODE.test(ids.bseCode)) return `invalid BSE code "${ids.bseCode}"`;
  if (!isValidIsin(ids.isin)) return `invalid ISIN "${ids.isin}"`;
  if (!ids.name.trim()) return 'missing name';
  return null;
}
