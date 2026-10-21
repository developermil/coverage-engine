import { createHash } from 'node:crypto';
import { type Classifier, RuleClassifier } from '../classify/rules.ts';
import type { StockIds } from '../watchlist/ids.ts';
import { intervalMs, loadSourcesConfig, type SourcesConfig } from '../config/sources.ts';
import { HttpError, PoliteClient } from './http.ts';
import type { FilingRef, FilingSource, Stock } from './types.ts';

export const BSE_USER_AGENT = 'coverage-engine/0.1 (equity research filings monitor; <=0.5 req/s)';
const API = 'https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w';
const ATTACH = 'https://www.bseindia.com/xml-data/corpfiling';
const BHAVCOPY = 'https://www.bseindia.com/download/BhavCopy/Equity';
// BSE's API serves its 404 error page without this Referer; the User-Agent stays honest.
const API_HEADERS = { Accept: 'application/json', Referer: 'https://www.bseindia.com/' };
const IST_MS = 330 * 60_000;
const MAX_PAGES = 50;

/** Rates come from config/sources.yaml (api.bseindia.com is stricter than the 0.5 req/s source default). */
export function bseClient(cfg: SourcesConfig['bse'] = loadSourcesConfig().bse): PoliteClient {
  return new PoliteClient({
    userAgent: cfg.user_agent,
    minIntervalMs: intervalMs(cfg.rps),
    hostIntervalMs: Object.fromEntries(Object.entries(cfg.hosts).map(([h, r]) => [h, intervalMs(r)])),
    retries: 3,
    backoffMs: 2000,
    cooldown: { hosts: cfg.cooldown.hosts, ms: cfg.cooldown.minutes * 60_000, maxPerRun: cfg.cooldown.max_per_run }, // D25
  });
}

interface AnnRow {
  NEWSID: string;
  DT_TM: string; // IST wall clock, no offset
  ATTACHMENTNAME: string | null;
  HEADLINE: string | null;
  NEWSSUB: string | null;
  CATEGORYNAME: string | null;
  SUBCATNAME: string | null;
  PDFFLAG: number;
}

interface AnnPage {
  Table?: AnnRow[];
  Table1?: { ROWCNT: number }[];
}

/** YYYYMMDD of the IST calendar day containing `d`. */
const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10).replaceAll('-', '');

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
    let seen = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams({
        pageno: String(page), strCat: '-1', strPrevDate: istDay(since), strScrip: stock.bseCode,
        strSearch: 'P', strToDate: istDay(until), strType: 'C', subcategory: '-1',
      });
      const url = `${API}?${q}`;
      const body = decode(await this.http.get(url, API_HEADERS));
      let data: AnnPage;
      try {
        data = JSON.parse(body) as AnnPage;
      } catch {
        throw new Error(`BSE announcements: non-JSON response for ${stock.bseCode}: ${body.slice(0, 120)}`);
      }
      const rows = data.Table ?? [];
      seen += rows.length;
      for (const r of rows) {
        const filedAt = parseIst(r.DT_TM);
        if (!r.ATTACHMENTNAME || filedAt < since) continue;
        const title = (r.NEWSSUB || r.HEADLINE || '').trim(); // HEADLINE is often just "Enclosed"
        refs.push({
          source: 'bse',
          sourceId: r.NEWSID,
          stockId: stock.id,
          docType: this.classifier.classify(title, `${(r.CATEGORYNAME ?? '').trim()} / ${(r.SUBCATNAME ?? '').trim()}`),
          title,
          url: `${ATTACH}/${r.PDFFLAG === 1 ? 'AttachHis' : 'AttachLive'}/${r.ATTACHMENTNAME}`,
          filedAt,
        });
      }
      if (rows.length === 0 || seen >= (data.Table1?.[0]?.ROWCNT ?? 0)) break;
    }
    return refs;
  }

  async download(ref: FilingRef): Promise<Uint8Array> {
    const bytes = await this.http.get(ref.url, { Accept: 'application/pdf' });
    if (decode(bytes.subarray(0, 5)) !== '%PDF-') throw new Error(`BSE download ${ref.url}: not a PDF`);
    return bytes;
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
