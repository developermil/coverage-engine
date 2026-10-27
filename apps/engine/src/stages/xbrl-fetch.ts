import { ingestXbrl } from '../metrics/ingest.ts';
import type { MetricRepo } from '../metrics/repo.ts';
import type { XbrlQuarter } from '../sources/bse.ts';
import { RequestCapError, SourceBlockedError, SourceCoolingError } from '../sources/http.ts';
import { parseResultsXbrl } from '../xbrl/parse.ts';
import type { JobLog, StageReport } from './job-log.ts';

/** What B-07b needs from BseSource: one scrip's XBRL list (1 api request) and the quarter's instance (.xml, else .html, D30); a lender's standalone file too when needed (D58). */
export interface XbrlBseSource {
  listResultsXbrl(bseCode: string): Promise<XbrlQuarter[]>;
  downloadXbrl(q: Pick<XbrlQuarter, 'url' | 'ixbrlUrl'>): Promise<string>;
}

export interface XbrlDoc {
  id: number;
  stockId: number;
  nseSymbol: string | null;
  bseCode: string | null;
  sector: string | null;
  url: string;
  filedAt: Date;
}

export type XbrlStatus = 'ingested' | 'skipped' | 'failed';

export interface XbrlFetchRepo extends JobLog {
  /** RESULTS documents not linked to another copy (B-19) whose XBRL is not fetched yet (xbrl_status null) or failed, by id. */
  listXbrlPending(): Promise<XbrlDoc[]>;
  markXbrl(id: number, status: XbrlStatus, error: string | null): Promise<void>;
}

export interface XbrlFetchReport extends StageReport {
  failed: number;
  skipped: number;
  rows: number; // metric rows written
  requests: Record<string, number>; // by host
}

/** D35: at most this many api.bseindia.com requests per run; the docs left over wait for the next run (failed, retryable). */
export const MAX_BSE_LISTS = 10;
const IST_MS = 330 * 60_000;
const QUARTER_ENDS = ['03-31', '06-30', '09-30', '12-31'];

/** The quarter a results filing reports: the last quarter end before its IST filing day (results come 30–60 days after). */
export function quarterEndBefore(filedAt: Date): string {
  const day = new Date(filedAt.getTime() + IST_MS).toISOString().slice(0, 10);
  const y = Number(day.slice(0, 4));
  const ends = [`${y - 1}-12-31`, ...QUARTER_ENDS.map((e) => `${y}-${e}`)];
  return ends.filter((e) => e < day).at(-1)!;
}

/**
 * D51/D58/D59: a lender's consolidated file without GNPA/NNPA: ingest takes them from the standalone file. Banks: a ratio missing
 * or filed as 0. NBFCs: only a ratio filed as 0, since NBFC XBRL usually carries no NPA concept at all (D52).
 */
function lacksNpaRatios(xml: string, sector: string | null): boolean {
  const r = parseResultsXbrl(xml, { industry: sector ?? undefined });
  if (r.kind !== 'results' || r.basis !== 'consolidated') return false;
  if (r.sector === 'bank') return !(r.metrics.gnpa_pct && r.metrics.nnpa_pct);
  return r.sector === 'nbfc' && r.warnings.some((w) => /^(gnpa|nnpa)_pct: filed as 0 on consolidated/.test(w));
}

const isStop = (err: unknown) => err instanceof SourceBlockedError || err instanceof SourceCoolingError;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * B-07b: each new RESULTS filing's XBRL, fetched once per filing (stock + quarter: a filing often lists several RESULTS docs,
 * which all get the one outcome; a quarter whose xbrl metrics are already stored is not fetched again) and ingested (general or BFSI parser, B-07/B-07c) with the filing as
 * source_doc_id. The XBRL comes from the scrip's BSE list only (capped per run, D35): NSE's results list is frozen at
 * Q3 FY25 (D57). The quarter is matched by period end. Outcome per doc: ingested, skipped (unsupported format; reason kept,
 * not fetched again) or failed (retried next run; the run error names it, and the digest footer lists it). A block stops
 * the run: the job is logged, then the error is thrown.
 */
export async function runXbrlFetch(opts: {
  repo: XbrlFetchRepo;
  metrics: MetricRepo;
  bse: XbrlBseSource;
  maxBseLists?: number;
  /** Only the first N filings (stock + quarter) of the pending list; the rest stay pending, untouched (capped live runs). */
  first?: number;
  /** D92 (serve sweep): only filings filed at or after this; older pending ones (the B-20 history) are left alone. */
  filedSince?: Date;
  log?: (m: string) => void;
}): Promise<XbrlFetchReport> {
  const { repo, metrics, bse, maxBseLists = MAX_BSE_LISTS, log = console.warn } = opts;
  const jobRunId = await repo.startJob('xbrl');
  const pending = (await repo.listXbrlPending()).filter((d) => !opts.filedSince || d.filedAt >= opts.filedSince);
  const filingKey = (d: XbrlDoc) => `${d.stockId}|${quarterEndBefore(d.filedAt)}`;
  const firstKeys = [...new Set(pending.map(filingKey))].slice(0, opts.first ?? Infinity);
  const docs = pending.filter((d) => firstKeys.includes(filingKey(d)));
  const outcomes = new Map<string, { status: XbrlStatus; error: string | null }>(); // this run's result per filing
  const requests: Record<string, number> = {};
  const count = (host: string) => (requests[host] = (requests[host] ?? 0) + 1);
  const failures: string[] = [];
  let nOut = 0;
  let skipped = 0;
  let rows = 0;
  let stop: unknown;
  let capped: string | null = null; // D92: a cap refused a request (nothing sent): the run ends, the rest stays pending

  // a quarter whose xbrl metrics are already stored (an earlier doc of the same filing) needs no request
  for (const d of docs) {
    const key = filingKey(d);
    if (!outcomes.has(key) && (await metrics.hasXbrl(d.stockId, new Date(`${quarterEndBefore(d.filedAt)}T00:00:00Z`)))) outcomes.set(key, { status: 'ingested', error: null });
  }

  for (const doc of docs) {
    const name = doc.nseSymbol ?? doc.bseCode ?? `stock ${doc.stockId}`;
    const periodEnd = quarterEndBefore(doc.filedAt);
    const seen = outcomes.get(filingKey(doc));
    if (seen) {
      await repo.markXbrl(doc.id, seen.status, seen.error);
      if (seen.status === 'ingested') nOut++;
      else if (seen.status === 'skipped') skipped++;
      else failures.push(`${name} #${doc.id}: ${seen.error}`);
      continue;
    }
    const mark = async (status: XbrlStatus, error: string | null) => {
      outcomes.set(filingKey(doc), { status, error });
      await repo.markXbrl(doc.id, status, error);
    };
    try {
      let xmls: string[] = [];
      if (doc.bseCode) {
        if ((requests['api.bseindia.com'] ?? 0) >= maxBseLists) throw new Error(`api.bseindia.com request cap ${maxBseLists} reached; next run`);
        count('api.bseindia.com');
        const q = (await bse.listResultsXbrl(doc.bseCode)).find((x) => x.periodEnd === periodEnd);
        if (q) {
          count('www.bseindia.com');
          xmls = [await bse.downloadXbrl(q)];
          if (q.standalone && lacksNpaRatios(xmls[0]!, doc.sector)) {
            count('www.bseindia.com');
            xmls.push(await bse.downloadXbrl(q.standalone));
          }
        }
      }
      if (!xmls.length) throw new Error(`no results XBRL listed for ${periodEnd} yet`);
      const r = await ingestXbrl({ repo: metrics, stockId: doc.stockId, sourceDocId: doc.id, xmls, industry: doc.sector ?? undefined, log });
      if (r.kind === 'written') {
        await mark('ingested', null);
        nOut++;
        rows += r.rows;
      } else {
        await mark('skipped', r.reason);
        skipped++;
      }
    } catch (err) {
      if (err instanceof RequestCapError) {
        capped = message(err);
        break;
      }
      await mark('failed', message(err));
      failures.push(`${name} #${doc.id}: ${message(err)}`);
      if (isStop(err)) {
        stop = err;
        break;
      }
    }
  }
  if (capped) log(`xbrl: stopped, ${capped}; ${new Set(docs.filter((d) => !outcomes.has(filingKey(d))).map(filingKey)).size} filing(s) stay pending`);

  if (stop && !failures.length) failures.push(message(stop));
  const result = { ok: failures.length === 0, nIn: docs.length, nOut, error: failures.length ? `${failures.length} failed: ${failures.join('; ')}` : null };
  await repo.finishJob(jobRunId, result);
  if (stop) throw stop;
  return { jobRunId, ...result, failed: failures.length, skipped, rows, requests };
}

export interface QuarterStock {
  stockId: number;
  nseSymbol: string | null;
  bseCode: string | null;
  sector: string | null;
}

export interface QuarterOutcome {
  name: string;
  status: 'stored' | XbrlStatus;
  rows: number;
  note: string | null;
}

/**
 * B-27 check: one quarter's XBRL for named stocks, whether or not a RESULTS row exists (source_doc_id null). Sends at most
 * `maxRequests` BSE requests in all (lists + files): at the cap, a lender's standalone file is not fetched (noted) and the
 * stocks left are failed. A quarter already stored costs 0 requests. A block is thrown after the job is logged.
 */
export async function fetchQuarterXbrl(opts: {
  repo: JobLog;
  metrics: MetricRepo;
  bse: XbrlBseSource;
  stocks: QuarterStock[];
  periodEnd: string;
  maxRequests: number;
  log?: (m: string) => void;
}): Promise<{ outcomes: QuarterOutcome[]; requests: Record<string, number> }> {
  const { repo, metrics, bse, periodEnd, maxRequests, log = console.warn } = opts;
  const jobRunId = await repo.startJob('xbrl');
  const requests: Record<string, number> = {};
  const total = () => Object.values(requests).reduce((a, b) => a + b, 0);
  const capNote = `BSE request cap ${maxRequests} reached`;
  const send = (host: string) => {
    if (total() >= maxRequests) throw new Error(capNote);
    requests[host] = (requests[host] ?? 0) + 1;
  };
  const outcomes: QuarterOutcome[] = [];
  let stop: unknown;
  for (const s of opts.stocks) {
    const name = s.nseSymbol ?? s.bseCode ?? `stock ${s.stockId}`;
    if (await metrics.hasXbrl(s.stockId, new Date(`${periodEnd}T00:00:00Z`))) {
      outcomes.push({ name, status: 'stored', rows: 0, note: null });
      continue;
    }
    try {
      if (!s.bseCode) throw new Error('no BSE code');
      send('api.bseindia.com');
      const q = (await bse.listResultsXbrl(s.bseCode)).find((x) => x.periodEnd === periodEnd);
      if (!q) throw new Error(`no results XBRL listed for ${periodEnd}`);
      send('www.bseindia.com');
      const xmls = [await bse.downloadXbrl(q)];
      let note: string | null = null;
      if (q.standalone && lacksNpaRatios(xmls[0]!, s.sector)) {
        if (total() >= maxRequests) note = `standalone file not fetched: ${capNote}`;
        else {
          send('www.bseindia.com');
          xmls.push(await bse.downloadXbrl(q.standalone));
        }
      }
      const r = await ingestXbrl({ repo: metrics, stockId: s.stockId, sourceDocId: null, xmls, industry: s.sector ?? undefined, log });
      outcomes.push(r.kind === 'written' ? { name, status: 'ingested', rows: r.rows, note } : { name, status: 'skipped', rows: 0, note: r.reason });
    } catch (err) {
      outcomes.push({ name, status: 'failed', rows: 0, note: message(err) });
      if (isStop(err)) {
        stop = err;
        break;
      }
    }
  }
  const failed = outcomes.filter((o) => o.status === 'failed');
  await repo.finishJob(jobRunId, {
    ok: failed.length === 0,
    nIn: opts.stocks.length,
    nOut: outcomes.filter((o) => o.status === 'ingested').length,
    error: failed.length ? `${failed.length} failed: ${failed.map((o) => `${o.name} ${periodEnd}: ${o.note}`).join('; ')}` : null,
  });
  if (stop) throw stop;
  return { outcomes, requests };
}
