import { ingestXbrl } from '../metrics/ingest.ts';
import type { MetricRepo } from '../metrics/repo.ts';
import type { XbrlQuarter } from '../sources/bse.ts';
import { SourceBlockedError, SourceCoolingError } from '../sources/http.ts';
import { NseRefusedError, type NseResultsXbrl } from '../sources/nse.ts';
import type { JobLog, StageReport } from './job-log.ts';

/** What B-07b needs from NseSource: the all-company results list (1 www request) and one nsearchives download per file. */
export interface XbrlNseSource {
  financialResults(): Promise<NseResultsXbrl[]>;
  downloadXbrl(url: string): Promise<string>;
}
/** What B-07b needs from BseSource: one scrip's XBRL list (1 api request) and the quarter's instance (.xml, else .html, D30). */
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

const isStop = (err: unknown) => err instanceof SourceBlockedError || err instanceof SourceCoolingError || err instanceof NseRefusedError;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * B-07b: each new RESULTS filing's XBRL, fetched once per filing (stock + quarter: a filing often lists several RESULTS docs,
 * which all get the one outcome; a quarter whose xbrl metrics are already stored is not fetched again) and ingested (general or BFSI parser, B-07/B-07c) with the filing as
 * source_doc_id. NSE's all-company results list is tried first (D35 primary; 1 request per run, only when a doc has an NSE
 * symbol), else the scrip's BSE list (capped per run, D35). The quarter is matched by period end. Outcome per doc:
 * ingested, skipped (unsupported format; reason kept, not fetched again) or failed (retried next run; the run error names it,
 * and the digest footer lists it). A block or NSE refusal stops the run: the job is logged, then the error is thrown.
 */
export async function runXbrlFetch(opts: {
  repo: XbrlFetchRepo;
  metrics: MetricRepo;
  nse: XbrlNseSource | null;
  bse: XbrlBseSource;
  maxBseLists?: number;
  /** Only the first N filings (stock + quarter) of the pending list; the rest stay pending, untouched (capped live runs). */
  first?: number;
  log?: (m: string) => void;
}): Promise<XbrlFetchReport> {
  const { repo, metrics, nse, bse, maxBseLists = MAX_BSE_LISTS, log = console.warn } = opts;
  const jobRunId = await repo.startJob('xbrl');
  const pending = await repo.listXbrlPending();
  const filingKey = (d: XbrlDoc) => `${d.stockId}|${quarterEndBefore(d.filedAt)}`;
  const firstKeys = [...new Set(pending.map(filingKey))].slice(0, opts.first ?? Infinity);
  const docs = pending.filter((d) => firstKeys.includes(filingKey(d)));
  const outcomes = new Map<string, { status: XbrlStatus; error: string | null }>(); // this run's result per filing
  const requests: Record<string, number> = {};
  const count = (host: string) => (requests[host] = (requests[host] ?? 0) + 1);
  const failures: string[] = [];
  const notes: string[] = [];
  let nOut = 0;
  let skipped = 0;
  let rows = 0;
  let stop: unknown;

  // a quarter whose xbrl metrics are already stored (an earlier doc of the same filing) needs no request
  for (const d of docs) {
    const key = filingKey(d);
    if (!outcomes.has(key) && (await metrics.hasXbrl(d.stockId, new Date(`${quarterEndBefore(d.filedAt)}T00:00:00Z`)))) outcomes.set(key, { status: 'ingested', error: null });
  }

  let nseRows: NseResultsXbrl[] = [];
  if (nse && docs.some((d) => d.nseSymbol && !outcomes.has(filingKey(d)))) {
    try {
      count('www.nseindia.com');
      nseRows = await nse.financialResults();
    } catch (err) {
      if (isStop(err)) stop = err;
      else notes.push(`NSE results list: ${message(err)} (BSE used)`);
    }
  }

  for (const doc of stop ? [] : docs) {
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
      const onNse = nseRows.filter((r) => r.symbol === doc.nseSymbol && r.periodEnd === periodEnd);
      if (nse && onNse.length) {
        // Consolidated and standalone both: a lender's consolidated file may lack the NPA ratios (D51).
        for (const r of onNse) {
          count('nsearchives.nseindia.com');
          xmls.push(await nse.downloadXbrl(r.xbrlUrl));
        }
      } else if (doc.bseCode) {
        if ((requests['api.bseindia.com'] ?? 0) >= maxBseLists) throw new Error(`api.bseindia.com request cap ${maxBseLists} reached; next run`);
        count('api.bseindia.com');
        const q = (await bse.listResultsXbrl(doc.bseCode)).find((x) => x.periodEnd === periodEnd);
        if (q) {
          count('www.bseindia.com');
          xmls = [await bse.downloadXbrl(q)];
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
      await mark('failed', message(err));
      failures.push(`${name} #${doc.id}: ${message(err)}`);
      if (isStop(err)) {
        stop = err;
        break;
      }
    }
  }

  if (stop && !failures.length) failures.push(message(stop));
  const parts = [...(failures.length ? [`${failures.length} failed: ${failures.join('; ')}`] : []), ...notes];
  const result = { ok: failures.length === 0, nIn: docs.length, nOut, error: parts.length ? parts.join('; ') : null };
  await repo.finishJob(jobRunId, result);
  if (stop) throw stop;
  return { jobRunId, ...result, failed: failures.length, skipped, rows, requests };
}
