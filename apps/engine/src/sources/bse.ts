import { createHash } from 'node:crypto';
import { type Classifier, RuleClassifier } from '../classify/rules.ts';
import type { StockIds } from '../watchlist/ids.ts';
import { intervalMs, loadSourcesConfig, type SourcesConfig } from '../config/sources.ts';
import { ixbrlToInstance } from '../xbrl/ixbrl.ts';
import { activeBseBudget } from './bse-budget.ts';
import { HttpError, PoliteClient, type PoliteClientOptions } from './http.ts';
import type { FilingRef, FilingSource, Stock } from './types.ts';

export const BSE_USER_AGENT = 'coverage-engine/0.1 (equity research filings monitor; <=0.5 req/s)';
const API = 'https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w';
const ATTACH = 'https://www.bseindia.com/xml-data/corpfiling';
const BHAVCOPY = 'https://www.bseindia.com/download/BhavCopy/Equity';
const XBRL_LIST = 'https://api.bseindia.com/BseIndiaAPI/api/Corp_FinanceResult_ng_new/w';
const XBRL_FILES = 'https://www.bseindia.com/XBRLFILES';
// BSE's API serves its 404 error page without this Referer; the User-Agent stays honest.
const API_HEADERS = { Accept: 'application/json', Referer: 'https://www.bseindia.com/' };
const IST_MS = 330 * 60_000;
const MAX_PAGES = 50;

/**
 * Rates come from config/sources.yaml (api.bseindia.com is stricter than the 0.5 req/s source default). `marketList` spaces
 * api.bseindia.com at `market_list_min_interval_ms` when that is slower than the host rate (never faster).
 */
export function bseClient(
  cfg: SourcesConfig['bse'] = loadSourcesConfig().bse,
  opts: { marketList?: boolean } = {},
  over: Partial<PoliteClientOptions> = {},
): PoliteClient {
  const hostIntervalMs = Object.fromEntries(Object.entries(cfg.hosts).map(([h, r]) => [h, intervalMs(r)]));
  if (opts.marketList) hostIntervalMs['api.bseindia.com'] = Math.max(hostIntervalMs['api.bseindia.com'] ?? 0, cfg.market_list_min_interval_ms);
  return new PoliteClient({
    userAgent: cfg.user_agent,
    minIntervalMs: intervalMs(cfg.rps),
    hostIntervalMs,
    retries: 3,
    backoffMs: 2000,
    cooldown: { hosts: cfg.cooldown.hosts, ms: cfg.cooldown.minutes * 60_000, maxPerRun: cfg.cooldown.max_per_run }, // D25
    noRetryHosts: ['api.bseindia.com', 'www.bseindia.com'], // D113: the retry after a no-response got the 403 (28 and 30 Oct)
    ...over,
    // D90: with BSE off a stage should not get here; if one does, its request is refused before sending (cap 0)
    ...(!cfg.enabled && { maxRequests: { ...over.maxRequests, 'api.bseindia.com': 0, 'www.bseindia.com': 0 } }),
    // D92/D113: under the daily budget the first 403 or no-response pauses BSE until 00:00 IST, so no cool-down wait and retry
    ...(cfg.enabled && activeBseBudget() && { ledger: activeBseBudget()!, cooldown: { hosts: [], ms: 0, maxPerRun: 0 } }),
  });
}

export interface AnnRow {
  NEWSID: string;
  SCRIP_CD?: number | string;
  DT_TM: string; // IST wall clock, no offset
  ATTACHMENTNAME: string | null;
  HEADLINE: string | null;
  NEWSSUB: string | null;
  CATEGORYNAME: string | null;
  SUBCATNAME: string | null;
  PDFFLAG: number;
}

/** The newest row a day's listing has shown (D32 high-water mark): DT_TM, NEWSID as a tie-break label. */
export interface RowMark {
  at: Date;
  id: string;
}

/** One IST day to list; `stopAt` = the day's stored mark (page only down to it), null = the whole day. */
export interface DayPlan {
  day: string; // YYYYMMDD
  stopAt: RowMark | null;
}

export interface DayListing {
  day: string;
  pages: number;
  rowCount: number; // BSE's ROWCNT for the day
  empty: boolean; // BSE sent `{}`
  complete: boolean; // every row down to the mark (or the day's last row) was seen
  newest: RowMark | null; // newest row seen, all scrips
}

export interface MarketListing {
  refs: FilingRef[];
  pages: number; // = api.bseindia.com requests, when none was retried
  rowsSeen: number; // all scrips
  days: DayListing[]; // in plan order, newest first; only days that were asked
  pending: string[]; // planned days not completed (request budget ran out, or the listing failed)
  error?: string; // the listing failed partway; refs of the pages read before it are kept
  raw?: AnnRow[]; // every row fetched, all scrips, as BSE sent it (`ce discover --save`; 0 extra requests)
}

interface AnnPage {
  Table?: AnnRow[];
  Table1?: { ROWCNT: number }[];
}

/** YYYYMMDD of the IST calendar day containing `d`. */
export const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10).replaceAll('-', '');

/** 00:00 IST of a YYYYMMDD day. */
export const istDayStart = (day: string) => new Date(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T00:00:00+05:30`);

function parseIst(s: string): Date {
  const [base = '', frac = ''] = s.split('.');
  return new Date(`${base}.${frac.padEnd(3, '0').slice(0, 3)}+05:30`);
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

export class BseSource implements FilingSource {
  readonly name = 'bse';
  private readonly http: PoliteClient;
  private readonly classifier: Classifier;

  constructor(http: PoliteClient = bseClient(), classifier: Classifier = new RuleClassifier()) {
    this.http = http;
    this.classifier = classifier;
  }

  async listFilings(stock: Stock, since: Date, until: Date = new Date()): Promise<FilingRef[]> {
    const refs: FilingRef[] = [];
    const r = await this.pages(stock.bseCode, since, until, MAX_PAGES, (rows) => {
      for (const row of rows) {
        const ref = this.toRef(row, stock.id, since);
        if (ref) refs.push(ref);
      }
    });
    if (r.error) throw r.error;
    return refs;
  }

  /**
   * D31/D32: the announcement listing for all scrips (`strScrip` empty), kept to the given stocks by SCRIP_CD. BSE answers a
   * multi-day window with all scrips as `{}` (probe 2026-10-24), so it is asked one IST day at a time, in plan order. Pages
   * come newest first, so a day with a mark stops at the first row older than the mark minus `overlapMs`. When `maxPages`
   * runs out, the day being paged and the days after it are returned as pending (never as complete), and nothing throws.
   * A failed request ends the listing the same way, with `error` set; the refs of the pages read before it are kept.
   */
  async listMarketFilings(stocks: Stock[], plan: DayPlan[], opts: { maxPages: number; overlapMs: number }): Promise<MarketListing> {
    const byCode = new Map(stocks.map((s) => [s.bseCode, s.id]));
    const out: MarketListing = { refs: [], pages: 0, rowsSeen: 0, days: [], pending: [], raw: [] };
    for (const { day, stopAt } of plan) {
      if (out.pages >= opts.maxPages) {
        out.pending.push(day);
        continue;
      }
      const since = istDayStart(day);
      const stopBefore = stopAt ? new Date(stopAt.at.getTime() - opts.overlapMs) : undefined;
      const r = await this.pages('', since, since, opts.maxPages - out.pages, (rows) => {
        out.raw!.push(...rows);
        for (const row of rows) {
          const stockId = byCode.get(String(row.SCRIP_CD ?? '').trim());
          const ref = stockId === undefined ? null : this.toRef(row, stockId, since);
          if (ref) out.refs.push(ref);
        }
      }, stopBefore);
      out.pages += r.pages;
      out.rowsSeen += r.rowsSeen;
      out.days.push({ day, pages: r.pages, rowCount: r.rowCount, empty: r.empty, complete: r.complete, newest: r.newest });
      if (r.error) {
        out.error = r.error.message;
        out.pending.push(...plan.slice(plan.findIndex((p) => p.day === day)).map((p) => p.day));
        break;
      }
      if (!r.complete) out.pending.push(day);
    }
    return out;
  }

  /**
   * AnnSubCategoryGetData pages for one scrip (or all, when `scrip` is empty), newest first, until ROWCNT rows, or until a
   * page shows a row filed before `stopBefore`. A failed request ends the paging with `error`; the pages before it were read.
   */
  private async pages(scrip: string, since: Date, until: Date, maxPages: number, onRows: (rows: AnnRow[]) => void, stopBefore?: Date) {
    let newest: RowMark | null = null;
    let seen = 0;
    let rowCount = 0;
    let page = 1;
    let empty = false; // BSE sent `{}` (no Table at all), not a page of rows
    for (; page <= maxPages; page++) {
      const q = new URLSearchParams({
        pageno: String(page), strCat: '-1', strPrevDate: istDay(since), strScrip: scrip,
        strSearch: 'P', strToDate: istDay(until), strType: 'C', subcategory: '-1',
      });
      let data: AnnPage;
      try {
        const body = decode(await this.http.get(`${API}?${q}`, API_HEADERS));
        try {
          data = JSON.parse(body) as AnnPage;
        } catch {
          throw new Error(`BSE announcements: non-JSON response for ${scrip || 'all scrips'}: ${body.slice(0, 120)}`);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        return { pages: page - 1, rowsSeen: seen, rowCount, complete: false, empty, newest, error };
      }
      empty = data.Table === undefined;
      const rows = data.Table ?? [];
      seen += rows.length;
      rowCount = data.Table1?.[0]?.ROWCNT ?? 0;
      onRows(rows);
      let reachedMark = false;
      for (const row of rows) {
        const at = parseIst(row.DT_TM);
        if (!newest || at > newest.at) newest = { at, id: row.NEWSID };
        if (stopBefore && at < stopBefore) reachedMark = true;
      }
      if (rows.length === 0 || seen >= rowCount || reachedMark) return { pages: page, rowsSeen: seen, rowCount, complete: true, empty, newest, error: null };
    }
    return { pages: page - 1, rowsSeen: seen, rowCount, complete: false, empty, newest, error: null };
  }

  private toRef(r: AnnRow, stockId: number, since: Date): FilingRef | null {
    const filedAt = parseIst(r.DT_TM);
    if (!r.ATTACHMENTNAME || filedAt < since) return null;
    const title = (r.NEWSSUB || r.HEADLINE || '').trim(); // HEADLINE is often just "Enclosed"
    return {
      source: 'bse',
      sourceId: r.NEWSID,
      stockId,
      docType: this.classifier.classify(title, `${(r.CATEGORYNAME ?? '').trim()} / ${(r.SUBCATNAME ?? '').trim()}`),
      title,
      url: `${ATTACH}/${r.PDFFLAG === 1 ? 'AttachHis' : 'AttachLive'}/${r.ATTACHMENTNAME}`,
      filedAt,
    };
  }

  async download(ref: FilingRef): Promise<Uint8Array> {
    const bytes = await this.http.get(ref.url, { Accept: 'application/pdf' });
    if (decode(bytes.subarray(0, 5)) !== '%PDF-') throw new Error(`BSE download ${ref.url}: not a PDF`);
    return bytes;
  }

  /** Results XBRL per quarter for one scrip (1 api.bseindia.com request). */
  async listResultsXbrl(bseCode: string): Promise<XbrlQuarter[]> {
    const q = new URLSearchParams({ SCRIP_CD: bseCode, FlagDur: '7', HFQ: '', ISUBGROUP_CODE: '', segment: 'C' });
    const body = decode(await this.http.get(`${XBRL_LIST}?${q}`, API_HEADERS));
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`BSE XBRL list: non-JSON response for ${bseCode}: ${body.slice(0, 120)}`);
    }
    return parseXbrlList(data);
  }

  /** The quarter's XBRL as an instance document: the .xml, or the inline .html converted (listed as the URL, or when BSE has no .xml: 404). */
  async downloadXbrl(q: Pick<XbrlQuarter, 'url' | 'ixbrlUrl'>): Promise<string> {
    if (q.url.endsWith('.html')) return ixbrlToInstance(decode(await this.http.get(q.url, { Accept: 'text/html' })));
    let text: string;
    try {
      text = decode(await this.http.get(q.url, { Accept: 'application/xml' }));
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404 && q.ixbrlUrl)) throw err;
      return ixbrlToInstance(decode(await this.http.get(q.ixbrlUrl, { Accept: 'text/html' })));
    }
    if (!/<(\w+:)?xbrl[\s>]/.test(text.slice(0, 5000))) throw new Error(`BSE XBRL ${q.url}: not an XBRL instance`);
    return text;
  }

  /**
   * Official BSE equity bhavcopy for the latest trading day on or before `asOf` (looks back 7 days).
   * BSE answers an unpublished day with 404 or with its HTML home page (200), so both count as missing.
   */
  async fetchMaster(asOf: Date = new Date()): Promise<{ day: string; url: string; bytes: number; sha256: string; skipped: string[]; master: BseMaster }> {
    const { text, ...rest } = await this.fetchBhavcopy(asOf);
    return { ...rest, master: parseBhavcopy(text) };
  }

  /** The raw bhavcopy CSV behind fetchMaster; B-08 reads prices from it (www host only, no API calls). */
  async fetchBhavcopy(asOf: Date = new Date()): Promise<{ day: string; url: string; bytes: number; sha256: string; skipped: string[]; text: string }> {
    const skipped: string[] = [];
    for (let back = 0; back < 7; back++) {
      const day = istDay(new Date(asOf.getTime() - back * 86_400_000));
      const url = `${BHAVCOPY}/BhavCopy_BSE_CM_0_0_0_${day}_F_0000.CSV`;
      try {
        const body = await this.http.get(url);
        const text = decode(body);
        if (text.startsWith('TradDt,')) {
          const sha256 = createHash('sha256').update(body).digest('hex');
          return { day, url, bytes: body.length, sha256, skipped, text };
        }
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) throw err;
      }
      skipped.push(day);
    }
    throw new Error(`BSE bhavcopy: none found in the 7 days to ${istDay(asOf)}`);
  }
}

/** One quarter's results XBRL (consolidated when filed, else standalone; the parser reports which). */
export interface XbrlQuarter {
  quarterCode: string; // e.g. JQ2026-2027
  periodEnd: string; // YYYY-MM-DD
  filedAt: Date;
  url: string;
  ixbrlUrl: string | null; // inline-XBRL .html, used when the .xml is missing
  /** The standalone file when a consolidated one is listed too: lenders take NPA ratios from it (D51, D58). */
  standalone: { url: string; ixbrlUrl: string | null } | null;
}

interface XbrlListRow {
  quarter_code: string;
  Fld_CreateDate: string; // IST wall clock
  XMLName: string | null;
  Consol_XMLName: string | null;
}

// Quarter codes: J/S/D/M + Q + fiscal year. Half-year (SH), nine-month (DN) and year (MC) rows are skipped.
const QUARTER_END: Record<string, (fy1: string, fy2: string) => string> = {
  J: (y) => `${y}-06-30`,
  S: (y) => `${y}-09-30`,
  D: (y) => `${y}-12-31`,
  M: (_, y) => `${y}-03-31`,
};

/**
 * Integrated Filing names point at an .html viewer or a FourOne copy; the instance B-07 parses is the IFIndAs .xml.
 * Some quarters (HUL Q1 FY27, taxonomy 2026-01-31) have only the inline-XBRL .html, so that is kept as the fallback.
 */
function xbrlUrls(name: string): { url: string; ixbrlUrl: string | null } | null {
  const base = /^IFIndasDuplicateUploadDocument\/(.+)_IFIndAs\.html$/.exec(name)?.[1] ?? /^FourOneUploadDocument\/(Integrated_Finance_.+)\.xml$/.exec(name)?.[1];
  if (base) {
    const stem = `${XBRL_FILES}/IFIndasDuplicateUploadDocument/${base}_IFIndAs`;
    return { url: `${stem}.xml`, ixbrlUrl: `${stem}.html` };
  }
  // Banks (IFBanking) and insurers (IFLI life, IFGI non-life) have no .xml on BSE (404 live, D57): their inline-XBRL .html is
  // fetched directly. The viewer name is listed with either extension (SBILIFE: `…_IFLI.xml`, 404 on 26 Oct).
  const bfsi = /^(?:FourOneUploadDocument\/(IF(Banking|LI|GI)_.+)\.xml|IF(?:Banking|LI|GI)DuplicateUploadDocument\/(IF(Banking|LI|GI)_.+)_IF(?:Banking|LI|GI)\.(?:xml|html))$/.exec(name);
  if (bfsi) {
    const [stem, kind] = bfsi[1] ? [bfsi[1], bfsi[2]] : [bfsi[3], bfsi[4]];
    return { url: `${XBRL_FILES}/IF${kind}DuplicateUploadDocument/${stem}_IF${kind}.html`, ixbrlUrl: null };
  }
  // NBFCs (IFNBFC) likewise: the listed .xml answered 404 (SBFC, 25 Oct), so the .html of the same name is fetched (D66).
  const nbfc = /^IFNBFCDuplicateUploadDocument\/(.+_IFNBFC)\.(?:xml|html)$/.exec(name);
  if (nbfc) return { url: `${XBRL_FILES}/IFNBFCDuplicateUploadDocument/${nbfc[1]}.html`, ixbrlUrl: null };
  return name.endsWith('.xml') ? { url: `${XBRL_FILES}/${name}`, ixbrlUrl: null } : null;
}

/** Corp_FinanceResult_ng_new → one XBRL per quarter, newest period first (latest filing wins for a quarter). */
export function parseXbrlList(json: unknown): XbrlQuarter[] {
  const rows = ((json as { Table?: XbrlListRow[] }).Table ?? []).slice();
  const byQuarter = new Map<string, XbrlQuarter>();
  for (const r of rows) {
    const m = /^([JSDM])Q(\d{4})-(\d{4})$/.exec(r.quarter_code);
    const urls = xbrlUrls(r.Consol_XMLName || r.XMLName || '');
    if (!m || !urls) continue;
    const standalone = r.Consol_XMLName && r.XMLName ? xbrlUrls(r.XMLName) : null;
    const q: XbrlQuarter = {
      quarterCode: r.quarter_code,
      periodEnd: QUARTER_END[m[1]!]!(m[2]!, m[3]!),
      filedAt: parseIst(r.Fld_CreateDate),
      ...urls,
      standalone: standalone && standalone.url !== urls.url ? standalone : null,
    };
    const seen = byQuarter.get(q.periodEnd);
    if (!seen || q.filedAt > seen.filedAt) byQuarter.set(q.periodEnd, q);
  }
  return [...byQuarter.values()].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
}

export type BseMaster = Map<string, { isin: string; name: string }>;

/** BSE code -> ISIN/name from the equity bhavcopy (CM segment, STK instruments). */
export function parseBhavcopy(text: string): BseMaster {
  const [header = '', ...lines] = text.split(/\r?\n/);
  const col = header.split(',');
  const at = (name: string) => {
    const i = col.indexOf(name);
    if (i < 0) throw new Error(`BSE bhavcopy: missing column ${name}`);
    return i;
  };
  const [sgmt, tp, code, isin, name] = ['Sgmt', 'FinInstrmTp', 'FinInstrmId', 'ISIN', 'FinInstrmNm'].map(at) as number[];
  const master: BseMaster = new Map();
  for (const line of lines) {
    const f = line.split(',');
    if (f[sgmt!] !== 'CM' || f[tp!] !== 'STK') continue;
    master.set(f[code!]!.trim(), { isin: (f[isin!] ?? '').trim(), name: (f[name!] ?? '').trim() });
  }
  return master;
}

const NOISE = new Set(['the', 'ltd', 'limited']);
const tokens = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((t) => t && !NOISE.has(t));

/** Normalised name comparison (case, punctuation, The/Ltd/Limited); BSE truncates names to 30 chars. */
export function namesMatch(csvName: string, bseName: string): boolean {
  const a = tokens(csvName);
  const b = tokens(bseName);
  const last = b.at(-1);
  if (last && b.length > a.length && ('ltd'.startsWith(last) || 'limited'.startsWith(last))) b.pop();
  if (b.length === 0 || b.length > a.length) return false;
  return b.every((t, i) => (i === b.length - 1 ? a[i]!.startsWith(t) : a[i] === t)) && (b.length === a.length || bseName.length >= 29);
}

export interface VerifyReport {
  verified: string[];
  mismatches: { bseCode: string; csvIsin: string; bseIsin: string }[];
  noIsin: string[]; // stop and ask the founder (D19); never guessed
  nameWarnings: { bseCode: string; csvName: string; bseName: string }[];
}

/** D19: the ISIN BSE returns must equal the CSV ISIN; names are a warning only. */
export function verifyWatchlist(rows: StockIds[], master: BseMaster): VerifyReport {
  const report: VerifyReport = { verified: [], mismatches: [], noIsin: [], nameWarnings: [] };
  for (const row of rows) {
    const bse = master.get(row.bseCode);
    if (!bse?.isin) {
      report.noIsin.push(row.bseCode);
      continue;
    }
    if (bse.isin !== row.isin) {
      report.mismatches.push({ bseCode: row.bseCode, csvIsin: row.isin, bseIsin: bse.isin });
      continue;
    }
    report.verified.push(row.bseCode);
    if (!namesMatch(row.name, bse.name)) report.nameWarnings.push({ bseCode: row.bseCode, csvName: row.name, bseName: bse.name });
  }
  return report;
}

/**
 * D19 with a per-code look-back (D32): rows are checked on the bhavcopy of `asOf` (or the last trading day before); a code with
 * no row there (not traded that day) is checked on the trading day before, up to `maxDays` bhavcopies. Each ISIN still has to
 * equal one official BSE bhavcopy; `verifiedOn` says which.
 */
export async function verifyWithLookback(
  rows: StockIds[],
  fetchMaster: (asOf: Date) => Promise<{ day: string; master: BseMaster }>,
  asOf: Date,
  maxDays = 5,
): Promise<VerifyReport & { verifiedOn: Record<string, string> }> {
  const out: VerifyReport & { verifiedOn: Record<string, string> } = { verified: [], mismatches: [], noIsin: [], nameWarnings: [], verifiedOn: {} };
  let left = rows;
  let at = asOf;
  for (let n = 0; n < maxDays && left.length; n++) {
    const { day, master } = await fetchMaster(at);
    const v = verifyWatchlist(left, master);
    out.verified.push(...v.verified);
    out.mismatches.push(...v.mismatches);
    out.nameWarnings.push(...v.nameWarnings);
    for (const code of v.verified) out.verifiedOn[code] = day;
    const missing = new Set(v.noIsin);
    left = left.filter((r) => missing.has(r.bseCode));
    at = new Date(istDayStart(day).getTime() - 12 * 3600_000);
  }
  out.noIsin = left.map((r) => r.bseCode);
  return out;
}
