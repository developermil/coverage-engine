// B-08 (D15, U5): EOD prices from the official BSE equity bhavcopy, the same file B-03 reads for ISINs.

export interface BhavcopyPrices {
  /** TradDt, YYYY-MM-DD. */
  date: string;
  /** BSE code -> close (INR) and traded volume (shares), CM segment STK instruments only. */
  rows: Map<string, { close: number; volume: number }>;
}

export function parseBhavcopyPrices(text: string): BhavcopyPrices {
  const [header = '', ...lines] = text.split(/\r?\n/);
  const col = header.split(',');
  const at = (name: string) => {
    const i = col.indexOf(name);
    if (i < 0) throw new Error(`BSE bhavcopy: missing column ${name}`);
    return i;
  };
  const [dt, sgmt, tp, code, close, vol] = ['TradDt', 'Sgmt', 'FinInstrmTp', 'FinInstrmId', 'ClsPric', 'TtlTradgVol'].map(at) as number[];
  const rows: BhavcopyPrices['rows'] = new Map();
  let date = '';
  for (const line of lines) {
    const f = line.split(',');
    if (f[sgmt!] !== 'CM' || f[tp!] !== 'STK') continue;
    const c = Number(f[close!]);
    const v = Number(f[vol!] || 0);
    if (!(c > 0) || !Number.isFinite(v)) throw new Error(`BSE bhavcopy: bad price row "${line.slice(0, 80)}"`);
    date ||= f[dt!]!.trim();
    rows.set(f[code!]!.trim(), { close: c, volume: v });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`BSE bhavcopy: no trade date (TradDt "${date}")`);
  return { date, rows };
}
