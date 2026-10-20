import type { StockRow } from '../watchlist/watchlist.ts';

export type Stock = StockRow;

export type DocType = 'RESULTS' | 'ANNUAL_REPORT' | 'TRANSCRIPT' | 'CONCALL_AUDIO' | 'INVESTOR_PPT' | 'OTHER';

export type DocStatus = 'discovered' | 'fetched' | 'extracted' | 'analysed' | 'failed';

export interface FilingRef {
  readonly source: string;
  readonly sourceId: string;
  readonly stockId: number;
  readonly docType: DocType;
  readonly title: string;
  readonly url: string;
  readonly filedAt: Date; // instant; displayed in IST
}

/** §2. `screener` is disabled by default (D1). */
export interface FilingSource {
  name: 'bse' | 'nse' | 'screener';
  listFilings(stock: Stock, since: Date): Promise<FilingRef[]>;
  download(ref: FilingRef): Promise<Uint8Array>;
}
