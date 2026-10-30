// D115: the NSE equity bhavcopy (UDiFF CM format, one zipped CSV per trading day on nsearchives) is the primary daily price
// file; the BSE file (bhavcopy.ts) is the fallback. Same column names as BSE's UDiFF file, plus ISIN, symbol and prev close.
import { inflateRawSync } from 'node:zlib';

export const nseBhavcopyUrl = (day: string) =>
  `https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${day.replaceAll('-', '')}_F_0000.csv.zip`;

export interface NseBhavRow {
  symbol: string;
  series: string;
  close: number;
  prevClose: number;
  volume: number;
}

export interface NseBhavcopy {
  /** TradDt, YYYY-MM-DD. */
  date: string;
  /** ISIN -> row, CM segment STK instruments only; EQ wins when an ISIN has more than one series. */
  rows: Map<string, NseBhavRow>;
}

/** The first (only) file of a zip, as UTF-8 text. Reads the central directory, so sizes are right even with a data descriptor. */
export function unzipSingle(zip: Uint8Array): string {
  const b = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('NSE bhavcopy: not a zip file');
  const cd = b.readUInt32LE(eocd + 16);
  if (b.readUInt32LE(cd) !== 0x02014b50) throw new Error('NSE bhavcopy: bad zip central directory');
  const method = b.readUInt16LE(cd + 10);
  const size = b.readUInt32LE(cd + 20);
  const local = b.readUInt32LE(cd + 42);
  const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
  const data = b.subarray(start, start + size);
  if (method === 0) return data.toString('utf8');
  if (method === 8) return inflateRawSync(data).toString('utf8');
  throw new Error(`NSE bhavcopy: zip method ${method} not supported`);
}

export function parseNseBhavcopy(text: string): NseBhavcopy {
  const [header = '', ...lines] = text.split(/\r?\n/);
  const col = header.split(',');
  const at = (name: string) => {
    const i = col.indexOf(name);
    if (i < 0) throw new Error(`NSE bhavcopy: missing column ${name}`);
    return i;
  };
  const [dt, sgmt, tp, isin, sym, srs, close, prev, vol] = ['TradDt', 'Sgmt', 'FinInstrmTp', 'ISIN', 'TckrSymb', 'SctySrs', 'ClsPric', 'PrvsClsgPric', 'TtlTradgVol'].map(at) as number[];
  const rows: NseBhavcopy['rows'] = new Map();
  let date = '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const f = line.split(',');
    if (f[sgmt!] !== 'CM' || f[tp!] !== 'STK') continue;
    const row = { symbol: f[sym!]!.trim(), series: f[srs!]!.trim(), close: Number(f[close!]), prevClose: Number(f[prev!]), volume: Number(f[vol!] || 0) };
    if (!(row.close > 0) || !Number.isFinite(row.prevClose) || !Number.isFinite(row.volume)) throw new Error(`NSE bhavcopy: bad price row "${line.slice(0, 80)}"`);
    date ||= f[dt!]!.trim();
    const key = f[isin!]!.trim();
    if (rows.get(key)?.series !== 'EQ') rows.set(key, row);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`NSE bhavcopy: no trade date (TradDt "${date}")`);
  return { date, rows };
}

const addDays = (day: string, n: number) => new Date(new Date(`${day}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);

/** Mon–Fri and not in `holidays` (IST dates, config/sources.yaml nse.trading_holidays). */
export const isTradingDay = (day: string, holidays: readonly string[]) => {
  const wd = new Date(`${day}T00:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && !holidays.includes(day);
};

/** The last trading day before `day`: its file is the newest one at the 07:30 IST slot. */
export function previousTradingDay(day: string, holidays: readonly string[]): string {
  let d = addDays(day, -1);
  while (!isTradingDay(d, holidays)) d = addDays(d, -1);
  return d;
}
