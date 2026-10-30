import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Classifier, RuleClassifier } from '../classify/rules.ts';
import { nseBhavcopyUrl } from '../prices/nse-bhavcopy.ts';
import { intervalMs, loadSourcesConfig, type SourcesConfig } from '../config/sources.ts';
import type { DayListing, DayPlan, MarketListing, RowMark } from './bse.ts';
import { HttpError, PoliteClient, type PoliteClientOptions, SourceBlockedError } from './http.ts';
import type { FilingRef, FilingSource, Stock } from './types.ts';

const HOME = 'https://www.nseindia.com/';
const API = 'https://www.nseindia.com/api/corporate-announcements';
const RESULTS_API = 'https://www.nseindia.com/api/corporates-financial-results';
// The User-Agent stays the configured honest one (D1, D25); these only say what we accept and where the session came from.
const API_HEADERS = { Accept: 'application/json', Referer: HOME };

/** D25 stop condition: NSE refused the honest User-Agent on warm-up or on the first API call. Not retried, not worked around. */
export class NseRefusedError extends Error {}

/** The NSE session cookies kept between runs (D54): name → value, and when the earliest of them expires (epoch ms). */
export interface StoredSession {
  cookies: Record<string, string>;
  expiresAt: number;
}

export interface NseSessionStore {
  load(): StoredSession | null;
  save(s: StoredSession): void;
  clear(): void;
}

// A stored session this close to its expiry is treated as expired; one without any Max-Age/Expires is kept this long.
const SESSION_MARGIN_MS = 5 * 60_000;
const DEFAULT_SESSION_MS = 30 * 60_000;

/** The session in a JSON file under data/ (gitignored). The values are never logged; a missing or corrupt file = no session. */
export class FileNseSession implements NseSessionStore {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  load(): StoredSession | null {
    let s: unknown;
    try {
      s = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      return null;
    }
    const { cookies, expiresAt } = (s ?? {}) as Partial<StoredSession>;
    if (typeof expiresAt !== 'number' || !cookies || typeof cookies !== 'object') return null;
    if (!Object.values(cookies).every((v) => typeof v === 'string')) return null;
    return { cookies, expiresAt };
  }

  save(s: StoredSession): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(s));
  }

  clear(): void {
    rmSync(this.path, { force: true });
  }
}

export const nseSession = () => new FileNseSession(process.env.NSE_SESSION_FILE || 'data/nse-session.json');

/** One host queue per NSE host, 0.2 req/s each (config/sources.yaml), cool-down after a 403, cookies from the homepage only. */
export function nseClient(cfg: SourcesConfig['nse'] = loadSourcesConfig().nse, over: Partial<PoliteClientOptions> = {}): PoliteClient {
  if (!cfg) throw new Error('config/sources.yaml: no `nse:` section (NSE is off)');
  return new PoliteClient({
    userAgent: cfg.user_agent,
    minIntervalMs: intervalMs(cfg.rps),
    hostIntervalMs: Object.fromEntries(Object.entries(cfg.hosts).map(([h, r]) => [h, intervalMs(r)])),
    retries: 3,
    backoffMs: 2000,
    cookies: true,
    cooldown: { hosts: cfg.cooldown.hosts, ms: cfg.cooldown.minutes * 60_000, maxPerRun: cfg.cooldown.max_per_run },
    ...over,
  });
}

/** A row of api/corporate-announcements (equities). */
export interface NseRow {
  symbol: string;
  desc: string | null; // subject, e.g. "Outcome of Board Meeting"
  attchmntText?: string | null; // the company's own description
  attchmntFile: string | null; // full URL on nsearchives.nseindia.com, or "-"
  sm_isin?: string | null;
  sm_name?: string | null;
  an_dt?: string | null; // "23-Oct-2026 18:01:05", IST
  sort_date?: string | null; // "2026-10-23 18:01:05", IST
  seq_id?: string | number | null;
}

/** A results XBRL on nsearchives, from api/corporates-financial-results (B-07c). */
export interface NseResultsXbrl {
  symbol: string;
  consolidated: boolean;
  periodEnd: string; // YYYY-MM-DD
  filedAt: Date | null;
  xbrlUrl: string;
}

const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

/** The corporates-financial-results answer (live, or the list saved on 25 Oct) -> rows with an nsearchives XBRL link; null on another shape. */
export function parseNseFinancialResults(data: unknown): NseResultsXbrl[] | null {
  const rows = Array.isArray(data) ? data : (data as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return null;
  return (rows as Record<string, unknown>[]).flatMap((r) => {
    const xbrlUrl = String(r.xbrl ?? '').trim();
    const end = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(String(r.toDate ?? '').trim());
    const mm = end && MONTHS[end[2]!.toLowerCase()];
    if (!NSEARCHIVES.test(xbrlUrl) || !end || !mm) return [];
    const filed = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}:\d{2})(:\d{2})?/.exec(String(r.filingDate ?? '').trim());
    const fm = filed && MONTHS[filed[2]!.toLowerCase()];
    return [{
      symbol: String(r.symbol ?? '').trim(),
      consolidated: /^consolidated$/i.test(String(r.consolidated ?? '').trim()),
      periodEnd: `${end[3]}-${mm}-${end[1]}`,
      filedAt: filed && fm ? new Date(`${filed[3]}-${fm}-${filed[1]}T${filed[4]}${filed[5] ?? ':00'}+05:30`) : null,
      xbrlUrl,
    }];
  });
}

/** IST wall clock from sort_date ("YYYY-MM-DD HH:MM:SS") or an_dt ("DD-Mon-YYYY HH:MM:SS"). */
export function nseTime(r: Pick<NseRow, 'sort_date' | 'an_dt'>): Date | null {
  const s = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(r.sort_date ?? '');
  if (s) return new Date(`${s[1]}-${s[2]}-${s[3]}T${s[4]}+05:30`);
  const a = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}:\d{2}:\d{2})/.exec(r.an_dt ?? '');
  const mm = a && MONTHS[a[2]!.toLowerCase()];
  return a && mm ? new Date(`${a[3]}-${mm}-${a[1]}T${a[4]}+05:30`) : null;
}

/** YYYYMMDD → DD-MM-YYYY (NSE's from_date/to_date). */
const nseDate = (day: string) => `${day.slice(6, 8)}-${day.slice(4, 6)}-${day.slice(0, 4)}`;
const istYmd = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10).replaceAll('-', '');
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

export class NseSource implements FilingSource {
  readonly name = 'nse';
  private readonly http: PoliteClient;
  private readonly classifier: Classifier;
  private readonly session: NseSessionStore | undefined;
  private readonly now: () => number;
  private warmed = false;
  private reused = false; // the cookies came from the session store, not from this run's warm-up
  private apiCalls = 0;

  constructor(
    http: PoliteClient = nseClient(),
    classifier: Classifier = new RuleClassifier(),
    opts: { session?: NseSessionStore; now?: () => number } = {},
  ) {
    this.http = http;
    this.classifier = classifier;
    this.session = opts.session;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * One request to the public homepage for its session cookies (D25). A 401/403 here is the stop condition. With a session
   * store (D54) a stored, unexpired session is used instead and no request is sent.
   */
  async warmUp(): Promise<void> {
    if (this.warmed) return;
    const stored = this.session?.load();
    if (stored && stored.expiresAt - this.now() > SESSION_MARGIN_MS) {
      this.http.setCookies(stored.cookies, stored.expiresAt);
      this.warmed = this.reused = true;
      return;
    }
    try {
      await this.http.get(HOME, { Accept: 'text/html' }, { cooldown: false });
    } catch (err) {
      if (refused(err)) throw new NseRefusedError(`NSE refused the honest User-Agent on warm-up (${(err as Error).message}); stop and ask (D25)`);
      throw err;
    }
    this.warmed = true;
    this.saveSession();
  }

  /** True when this run's cookies came from the session store (no warm-up request was sent). */
  sessionReused(): boolean {
    return this.reused;
  }

  private saveSession() {
    if (!this.session) return;
    const { cookies, expiresAt } = this.http.cookieState();
    if (Object.keys(cookies).length) this.session.save({ cookies, expiresAt: expiresAt ?? this.now() + DEFAULT_SESSION_MS });
  }

  /**
   * An NSE API GET. A 401/403 on the run's first API call is the D25 stop, except when the cookies were reused from the store:
   * then the session is dropped, the homepage warmed up once and the call retried once under the same rule (D54).
   */
  private async apiGet(url: string): Promise<string> {
    const first = this.apiCalls++ === 0;
    let body: string;
    try {
      body = decode(await this.http.get(url, API_HEADERS, { cooldown: !first }));
    } catch (err) {
      if (!(first && refused(err))) throw err;
      this.session?.clear();
      if (!this.reused) throw new NseRefusedError(`NSE refused the honest User-Agent on the first API call (${(err as Error).message}); stop and ask (D25)`);
      this.http.setCookies({});
      this.warmed = this.reused = false;
      this.apiCalls = 0;
      await this.warmUp();
      return this.apiGet(url);
    }
    this.saveSession(); // NSE may refresh its cookies on API answers
    return body;
  }

  /** api/corporate-announcements for one symbol (or all companies, when `symbol` is empty) and an IST day window. */
  async announcements(symbol: string, fromDay: string, toDay: string): Promise<NseRow[]> {
    await this.warmUp();
    const q = new URLSearchParams({ index: 'equities', ...(symbol ? { symbol } : {}), from_date: nseDate(fromDay), to_date: nseDate(toDay) });
    const body = await this.apiGet(`${API}?${q}`);
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`NSE announcements: non-JSON response for ${symbol || 'all companies'}: ${body.slice(0, 120)}`);
    }
    const rows = Array.isArray(data) ? data : (data as { data?: unknown }).data;
    if (!Array.isArray(rows)) throw new Error(`NSE announcements: unexpected shape for ${symbol || 'all companies'}: ${body.slice(0, 120)}`);
    return rows as NseRow[];
  }

  /** All companies' latest quarterly results (one request after the warm-up), kept to rows with an nsearchives XBRL link. */
  async financialResults(onBody?: (body: string) => void): Promise<NseResultsXbrl[]> {
    await this.warmUp();
    const q = new URLSearchParams({ index: 'equities', period: 'Quarterly' });
    const body = await this.apiGet(`${RESULTS_API}?${q}`);
    onBody?.(body);
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`NSE financial results: non-JSON response: ${body.slice(0, 120)}`);
    }
    const rows = parseNseFinancialResults(data);
    if (!rows) throw new Error(`NSE financial results: unexpected shape: ${body.slice(0, 120)}`);
    return rows;
  }

  /** One results XBRL instance from nsearchives (B-07c). Any other host is refused without a request. */
  /** D115: the zipped CM bhavcopy of one trading day (nsearchives; same warm-up and session as the filings). */
  async downloadBhavcopy(day: string): Promise<Uint8Array> {
    await this.warmUp();
    return this.http.get(nseBhavcopyUrl(day), { Accept: 'application/zip', Referer: HOME });
  }

  async downloadXbrl(url: string): Promise<string> {
    if (!NSEARCHIVES.test(url)) throw new Error(`NSE XBRL ${url}: not an nsearchives URL`);
    await this.warmUp();
    const text = decode(await this.http.get(url, { Accept: 'application/xml', Referer: HOME }));
    if (!/<(\w+:)?xbrl[\s>]/.test(text.slice(0, 5000))) throw new Error(`NSE XBRL ${url}: not an XBRL instance`);
    return text;
  }

  async listFilings(stock: Stock, since: Date, until: Date = new Date()): Promise<FilingRef[]> {
    const rows = await this.announcements(stock.nseSymbol, istYmd(since), istYmd(until));
    return rows.flatMap((r) => this.toRef(r, stock.id, since) ?? []);
  }

  /**
   * D32 design with source='nse': all companies for one IST day per request (NSE returns the whole day in one answer, no
   * pages), kept to the given stocks by NSE symbol, else ISIN. A day is complete when its request succeeded; `stopAt` needs no
   * paging here. Budget and failure behave as on BSE: the rest is pending, refs already read are kept.
   */
  async listMarketFilings(stocks: Stock[], plan: DayPlan[], opts: { maxPages: number; overlapMs: number }): Promise<MarketListing> {
    const bySymbol = new Map(stocks.map((s) => [s.nseSymbol, s.id]));
    const byIsin = new Map(stocks.map((s) => [s.isin, s.id]));
    const out: MarketListing = { refs: [], pages: 0, rowsSeen: 0, days: [], pending: [] };
    for (const [i, { day }] of plan.entries()) {
      if (out.pages >= opts.maxPages) {
        out.pending.push(day);
        continue;
      }
      let rows: NseRow[];
      try {
        rows = await this.announcements('', day, day);
      } catch (err) {
        if (err instanceof NseRefusedError) throw err;
        out.error = err instanceof Error ? err.message : String(err);
        out.pending.push(...plan.slice(i).map((p) => p.day));
        break;
      }
      out.pages++;
      out.rowsSeen += rows.length;
      const since = new Date(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T00:00:00+05:30`);
      let newest: RowMark | null = null;
      for (const r of rows) {
        const at = nseTime(r);
        if (at && (!newest || at > newest.at)) newest = { at, id: rowId(r) };
        const stockId = bySymbol.get(r.symbol?.trim()) ?? byIsin.get((r.sm_isin ?? '').trim());
        const ref = stockId === undefined ? null : this.toRef(r, stockId, since);
        if (ref) out.refs.push(ref);
      }
      const d: DayListing = { day, pages: 1, rowCount: rows.length, empty: rows.length === 0, complete: true, newest };
      out.days.push(d);
    }
    return out;
  }

  toRef(r: NseRow, stockId: number, since: Date): FilingRef | null {
    const filedAt = nseTime(r);
    const url = (r.attchmntFile ?? '').trim();
    if (!filedAt || filedAt < since || !/^https:\/\/[a-z.]*nseindia\.com\//i.test(url)) return null;
    const subject = (r.desc ?? '').trim();
    const text = (r.attchmntText ?? '').trim();
    return {
      source: 'nse',
      sourceId: rowId(r),
      stockId,
      // NSE's subject plays BSE's category; the company's text, else the subject, is the title.
      docType: this.classifier.classify(text || subject, subject),
      title: text || subject,
      url,
      filedAt,
    };
  }

  async download(ref: FilingRef): Promise<Uint8Array> {
    await this.warmUp();
    const bytes = await this.http.get(ref.url, { Accept: 'application/pdf', Referer: HOME });
    if (decode(bytes.subarray(0, 5)) !== '%PDF-') throw new Error(`NSE download ${ref.url}: not a PDF`);
    return bytes;
  }
}

/** seq_id when NSE sends one, else the attachment file name (unique per filing). */
function rowId(r: NseRow): string {
  if (r.seq_id !== undefined && r.seq_id !== null && String(r.seq_id).trim()) return String(r.seq_id).trim();
  return (r.attchmntFile ?? '').split('/').pop() ?? '';
}

const NSEARCHIVES = /^https:\/\/nsearchives\.nseindia\.com\//i;
const refused = (err: unknown) => err instanceof SourceBlockedError || (err instanceof HttpError && err.status === 401);
