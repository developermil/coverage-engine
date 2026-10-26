import { ingestXbrl } from '../metrics/ingest.ts';
import type { MetricRepo, MetricRow } from '../metrics/repo.ts';
import type { XbrlQuarter } from '../sources/bse.ts';
import type { NseResultsXbrl } from '../sources/nse.ts';
import { SourceBlockedError, SourceCoolingError } from '../sources/http.ts';
import { parseResultsXbrl } from '../xbrl/parse.ts';
import type { JobLog, StageReport } from './job-log.ts';
import type { XbrlBseSource } from './xbrl-fetch.ts';

const IST_MS = 330 * 60_000;
const QUARTER_ENDS = ['12-31', '09-30', '06-30', '03-31'];
export const API_HOST = 'api.bseindia.com';
export const WWW_HOST = 'www.bseindia.com';
export const NSE_ARCHIVES_HOST = 'nsearchives.nseindia.com';

/**
 * Pre-Integrated quarters (to Dec 2024) from NSE's saved all-company results list (D56 (5): it is frozen at Q3 FY25): BSE's
 * `Banking_`/`NBFC_`/`Main_Ind_As_` files answered 404 on 26 Oct (11 of 11). No list request; one nsearchives request per file.
 */
export interface NseHistory {
  list: NseResultsXbrl[];
  download(url: string): Promise<string>;
}

/** BSE Integrated Filing names (from Mar 2025): always fetched from BSE. */
const INTEGRATED = /\/IF[A-Za-z]+DuplicateUploadDocument\/|Integrated_Finance/;
const nseKey = (symbol: string, periodEnd: string) => `${symbol}|${periodEnd}`;

export interface HistoryStock {
  stockId: number;
  name: string;
  bseCode: string | null;
  sector: string | null;
}

export interface HistoryRepo extends JobLog {
  /** Per stock, the period ends (YYYY-MM-DD) that have any method-xbrl metric row. One query for all stocks. */
  storedXbrlQuarters(stockIds: number[]): Promise<Map<number, Set<string>>>;
}

/** The scrip's BSE XBRL list, kept for the IST day it was fetched: a re-run that day sends no list request. */
export interface ListCache {
  get(bseCode: string): XbrlQuarter[] | null;
  put(bseCode: string, quarters: XbrlQuarter[]): void;
}

/** Quarters whose file the parser cannot read (unsupported format): kept with the reason, never fetched again. */
export interface SkipLedger {
  get(key: string): string | undefined;
  set(key: string, reason: string): void;
}

/** The last `n` quarter ends before the IST day of `now`, newest first. */
export function lastQuarterEnds(now: Date, n: number): string[] {
  const day = new Date(now.getTime() + IST_MS).toISOString().slice(0, 10);
  const out: string[] = [];
  for (let y = Number(day.slice(0, 4)); out.length < n; y--) for (const e of QUARTER_ENDS) if (`${y}-${e}` < day && out.length < n) out.push(`${y}-${e}`);
  return out;
}

const skipKey = (s: HistoryStock, periodEnd: string) => `${s.bseCode}|${periodEnd}`;
/** D51/D58: the sectors whose consolidated file may lack NPA ratios, so the standalone file is fetched too (upper bound only). */
const LENDER = /bank|nbfc|non banking|housing finance|financial institution/i;

export interface HistoryPlanItem {
  stock: HistoryStock;
  /** Quarter ends assumed missing before the list is read (the last N, minus stored and skipped). */
  missing: string[];
  listCached: boolean;
}

export interface HistoryPlan {
  quarters: number;
  /** The N + 1 quarter ends a stock's N quarters are counted in (the newest may not be filed yet). */
  window: string[];
  complete: HistoryStock[];
  noBseCode: HistoryStock[];
  items: HistoryPlanItem[];
  apiRequests: number;
  wwwRequests: number;
  /** Lenders' standalone files (fetched only when the consolidated file lacks NPA ratios): at most this many more. */
  wwwStandaloneMax: number;
  /** Pre-Integrated quarters planned on nsearchives (saved NSE results list); + at most as many standalone files. */
  nseRequests: number;
}

/**
 * B-20 (D74): which (stock, quarter) pairs lack XBRL metrics. A stock is complete when N of the last N + 1 quarter ends are
 * stored; else it costs one BSE list request (0 when listed earlier the same IST day) and one www request per missing quarter.
 */
export function planHistory(o: { stocks: HistoryStock[]; stored: Map<number, Set<string>>; quarters: number; now: Date; lists: ListCache; skips: SkipLedger; nse?: Set<string> }): HistoryPlan {
  const window = lastQuarterEnds(o.now, o.quarters + 1);
  const plan: HistoryPlan = { quarters: o.quarters, window, complete: [], noBseCode: [], items: [], apiRequests: 0, wwwRequests: 0, wwwStandaloneMax: 0, nseRequests: 0 };
  for (const s of o.stocks) {
    const have = o.stored.get(s.stockId) ?? new Set<string>();
    if (window.filter((q) => have.has(q)).length >= o.quarters) {
      plan.complete.push(s);
      continue;
    }
    if (!s.bseCode) {
      plan.noBseCode.push(s);
      continue;
    }
    const listCached = o.lists.get(s.bseCode) !== null;
    const missing = window.slice(0, o.quarters).filter((q) => !have.has(q) && o.skips.get(skipKey(s, q)) === undefined);
    plan.items.push({ stock: s, missing, listCached });
    if (!listCached) plan.apiRequests++;
    const onNse = missing.filter((q) => o.nse?.has(nseKey(s.name, q))).length;
    plan.nseRequests += onNse;
    plan.wwwRequests += missing.length - onNse;
    if (LENDER.test(s.sector ?? '')) plan.wwwStandaloneMax += missing.length - onNse;
  }
  return plan;
}

export interface PlanGroup {
  items: HistoryPlanItem[];
  api: number;
  www: number;
  standaloneMax: number;
}

/**
 * Splits the stocks to fetch into `n` runs (`--stocks` groups) of near-equal size: costliest worst case first, each to the
 * group with the lowest worst case that still has room, so lenders (standalone files) are spread evenly.
 */
export function splitPlan(plan: HistoryPlan, n: number): PlanGroup[] {
  const size = Math.ceil(plan.items.length / n);
  const cost = (i: HistoryPlanItem) => ({ api: i.listCached ? 0 : 1, www: i.missing.length, standaloneMax: LENDER.test(i.stock.sector ?? '') ? i.missing.length : 0 });
  const worst = (g: PlanGroup) => g.www + g.standaloneMax;
  const groups: PlanGroup[] = Array.from({ length: n }, () => ({ items: [], api: 0, www: 0, standaloneMax: 0 }));
  const items = [...plan.items].sort((a, b) => {
    const ca = cost(a);
    const cb = cost(b);
    return cb.www + cb.standaloneMax - (ca.www + ca.standaloneMax);
  });
  for (const item of items) {
    const g = groups.filter((x) => x.items.length < size).reduce((a, b) => (worst(b) < worst(a) || (worst(b) === worst(a) && b.items.length < a.items.length) ? b : a));
    const c = cost(item);
    g.items.push(item);
    g.api += c.api;
    g.www += c.www;
    g.standaloneMax += c.standaloneMax;
  }
  return groups.filter((g) => g.items.length);
}

export type QuarterStatus = 'ingested' | 'skipped' | 'failed' | 'not_listed' | 'capped';

export interface HistoryReport extends StageReport {
  plan: HistoryPlan;
  requests: Record<string, number>;
  outcomes: { name: string; periodEnd: string; status: QuarterStatus; note: string | null }[];
  rows: number;
  /** Stocks with ≥ N xbrl quarters in the window after the run. */
  covered: number;
  stopped: string | null;
}

const isStop = (err: unknown) => err instanceof SourceBlockedError || err instanceof SourceCoolingError;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** D51/D58/D59 (as in B-07b): a lender's consolidated file without usable GNPA/NNPA needs the standalone file too. */
function lacksNpaRatios(xml: string, sector: string | null): boolean {
  const r = parseResultsXbrl(xml, { industry: sector ?? undefined });
  if (r.kind !== 'results' || r.basis !== 'consolidated') return false;
  if (r.sector === 'bank') return !(r.metrics.gnpa_pct && r.metrics.nnpa_pct);
  return r.sector === 'nbfc' && r.warnings.some((w) => /^(gnpa|nnpa)_pct: filed as 0 on consolidated/.test(w));
}

/** Collects one stock's metric rows so they reach the database in one write (one transaction) per stock. */
class StockBuffer implements MetricRepo {
  readonly rows: MetricRow[] = [];
  private readonly inner: MetricRepo;
  constructor(inner: MetricRepo) {
    this.inner = inner;
  }
  async upsertMetrics(rows: MetricRow[]) {
    this.rows.push(...rows);
  }
  listMetrics(...a: Parameters<MetricRepo['listMetrics']>) {
    return this.inner.listMetrics(...a);
  }
  hasXbrl(...a: Parameters<MetricRepo['hasXbrl']>) {
    return this.inner.hasXbrl(...a);
  }
}

/**
 * `ce backfill-history` (B-20, D74): each pilot stock's last N listed quarters of results XBRL, through the B-07b path (BSE
 * only, D57): one list request per stock, one www request per missing quarter (+ a lender's standalone file, D58). Resumable:
 * only missing quarters are fetched, lists are reused for the IST day, parser skips are not fetched again. Per-run caps per host
 * (`maxApi`, `maxWww`); a request over a cap is not sent and its quarter is `capped`. `concurrency` stocks are worked at once;
 * the shared PoliteClient still queues each host and spaces every request (per-host and source rate), so concurrency only
 * overlaps the api and www queues. A block (403, or a cooling host) stops every worker; the job is logged, then it is thrown.
 */
export async function runHistoryBackfill(o: {
  repo: HistoryRepo;
  metrics: MetricRepo;
  bse: XbrlBseSource;
  stocks: HistoryStock[];
  quarters: number;
  now: Date;
  lists: ListCache;
  skips: SkipLedger;
  maxApi: number;
  maxWww: number;
  concurrency?: number;
  dryRun?: boolean;
  log?: (m: string) => void;
  nse?: NseHistory;
  /** nsearchives requests per run (default `maxWww`). */
  maxNse?: number;
  /** Keeps the text of a file the parser skipped (`<scrip>-<period end>.xml`), so the reason can be checked offline. */
  saveSkipped?: (name: string, text: string) => void;
}): Promise<HistoryReport> {
  const { repo, metrics, bse, lists, skips, log = console.warn } = o;
  const stored = await repo.storedXbrlQuarters(o.stocks.map((s) => s.stockId));
  const nseRows = new Map<string, NseResultsXbrl[]>();
  for (const r of o.nse?.list ?? []) (nseRows.get(nseKey(r.symbol, r.periodEnd)) ?? nseRows.set(nseKey(r.symbol, r.periodEnd), []).get(nseKey(r.symbol, r.periodEnd))!).push(r);
  const plan = planHistory({ stocks: o.stocks, stored, quarters: o.quarters, now: o.now, lists, skips, nse: new Set(nseRows.keys()) });
  const requests: Record<string, number> = {};
  const outcomes: HistoryReport['outcomes'] = [];
  if (o.dryRun) return { jobRunId: 0, ok: true, nIn: plan.items.length, nOut: 0, error: null, plan, requests, outcomes, rows: 0, covered: plan.complete.length, stopped: null };

  const jobRunId = await repo.startJob('backfill-history');
  const today = new Date(o.now.getTime() + IST_MS).toISOString().slice(0, 10);
  let stop: unknown;
  let rows = 0;
  /** Takes a request slot on `host` or returns false at its cap; synchronous, so concurrent workers never pass a cap. */
  const slot = (host: string, cap: number) => {
    if (stop || (requests[host] ?? 0) >= cap) return false;
    requests[host] = (requests[host] ?? 0) + 1;
    return true;
  };
  const fail = (err: unknown) => {
    if (isStop(err)) stop ??= err;
  };

  const work = async (item: HistoryPlanItem) => {
    const s = item.stock;
    const out = (periodEnd: string, status: QuarterStatus, note: string | null) => outcomes.push({ name: s.name, periodEnd, status, note });
    let listed = lists.get(s.bseCode!);
    if (!listed) {
      if (!slot(API_HOST, o.maxApi)) return item.missing.forEach((q) => out(q, 'capped', stop ? 'stopped' : `${API_HOST} cap ${o.maxApi}`));
      try {
        listed = await bse.listResultsXbrl(s.bseCode!);
        lists.put(s.bseCode!, listed);
      } catch (err) {
        fail(err);
        return item.missing.forEach((q) => out(q, 'failed', `list: ${message(err)}`));
      }
    }
    // the N newest listed quarters (the newest quarter end may not be filed yet)
    const have = stored.get(s.stockId) ?? new Set<string>();
    const target = [...new Set(listed.map((q) => q.periodEnd))].filter((q) => q < today).sort().reverse().slice(0, o.quarters);
    for (const q of item.missing) if (!target.includes(q)) out(q, 'not_listed', q === plan.window[0] ? 'newest quarter, not filed yet' : null);
    const buffer = new StockBuffer(metrics);
    for (const periodEnd of target) {
      if (have.has(periodEnd) || skips.get(skipKey(s, periodEnd)) !== undefined) continue;
      const listedQ = listed.find((x) => x.periodEnd === periodEnd)!;
      const rows = INTEGRATED.test(listedQ.url) ? undefined : nseRows.get(nseKey(s.name, periodEnd));
      const cons = rows?.find((r) => r.consolidated);
      const std = rows?.find((r) => !r.consolidated);
      const nseRef = (url: string) => ({ url, ixbrlUrl: null });
      const q: XbrlQuarter = rows?.length ? { ...listedQ, ...nseRef((cons ?? std)!.xbrlUrl), standalone: cons && std ? nseRef(std.xbrlUrl) : null } : listedQ;
      const [host, cap] = rows?.length ? [NSE_ARCHIVES_HOST, o.maxNse ?? o.maxWww] : [WWW_HOST, o.maxWww];
      const download = (ref: { url: string; ixbrlUrl: string | null }) => (rows?.length && o.nse ? o.nse.download(ref.url) : bse.downloadXbrl(ref));
      if (!slot(host, cap)) {
        out(periodEnd, 'capped', stop ? 'stopped' : `${host} cap ${cap}`);
        continue;
      }
      try {
        const xmls = [await download(q)];
        let note: string | null = null;
        if (q.standalone && lacksNpaRatios(xmls[0]!, s.sector)) {
          if (slot(host, cap)) xmls.push(await download(q.standalone));
          else note = `standalone file not fetched: ${host} cap ${cap}`;
        }
        const r = await ingestXbrl({ repo: buffer, stockId: s.stockId, sourceDocId: null, xmls, industry: s.sector ?? undefined, log });
        if (r.kind === 'written') out(periodEnd, 'ingested', note);
        else {
          skips.set(skipKey(s, periodEnd), r.reason);
          o.saveSkipped?.(`${s.bseCode}-${periodEnd}.xml`, xmls[0]!);
          out(periodEnd, 'skipped', r.reason);
        }
      } catch (err) {
        fail(err);
        out(periodEnd, 'failed', message(err));
      }
    }
    if (buffer.rows.length) {
      await metrics.upsertMetrics(buffer.rows); // batch: one write per stock
      rows += buffer.rows.length;
      for (const r of buffer.rows) if (r.method === 'xbrl') have.add(r.periodEnd.toISOString().slice(0, 10));
      stored.set(s.stockId, have);
    }
  };

  const queue = [...plan.items];
  const workers = Array.from({ length: Math.max(1, o.concurrency ?? 2) }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) await work(item);
  });
  await Promise.all(workers);

  const covered = o.stocks.filter((s) => plan.window.filter((q) => stored.get(s.stockId)?.has(q)).length >= o.quarters).length;
  const failed = outcomes.filter((x) => x.status === 'failed' || x.status === 'capped');
  const stopped = stop ? message(stop) : null;
  const result = {
    ok: failed.length === 0 && !stop,
    nIn: plan.items.length,
    nOut: outcomes.filter((x) => x.status === 'ingested').length,
    error: stopped ?? (failed.length ? `${failed.length} quarter(s) not fetched: ${failed.slice(0, 10).map((x) => `${x.name} ${x.periodEnd} ${x.status}${x.note ? ` (${x.note})` : ''}`).join('; ')}` : null),
  };
  await repo.finishJob(jobRunId, result);
  if (stop) throw stop;
  return { jobRunId, ...result, plan, requests, outcomes, rows, covered, stopped };
}
