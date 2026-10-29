/**
 * D92: budgeted BSE mode for the shadow run. Every BSE request of every job counts against a hard cap per host and IST day,
 * kept in the database (`bse_request`), so it holds across jobs and restarts. A request over the cap is not sent. The first
 * 403 pauses BSE for the rest of the IST day (D66 semantics, day-long). Each request is logged with the slot that sent it.
 */
import { RequestCapError, type RequestLedger, SourceBlockedError, SourceCoolingError } from './http.ts';

export const API_HOST = 'api.bseindia.com';
export const WWW_HOST = 'www.bseindia.com';

/** What a request is for; `bseUseAllowed` decides per serve job. */
export type BseUse = 'crosscheck' | 'xbrl' | 'fetch' | 'prices' | 'per-stock';

/** The serve job a request belongs to (null = a manual `ce` command); `slot` is its IST "YYYY-MM-DDTHH:MM". */
export interface BseContext {
  job: string | null;
  slot: string | null;
}

/**
 * Per serve job: the 05:30 sweep may run the D35 cross-check, XBRL of new results filings and BSE document fetches; the
 * 07:30 bhavcopy the BSE price file; the 12:30 / 18:30 discovers are NSE only. Manual commands are not restricted here
 * (they still count against the daily caps). D107 minimal mode (`crosscheck: false`): the sweep runs no cross-check.
 */
export function bseUseAllowed(job: string | null, use: BseUse, o: { crosscheck?: boolean } = {}): boolean {
  if (job === null) return true;
  if (job === 'sweep') return (use === 'crosscheck' && o.crosscheck !== false) || use === 'xbrl' || use === 'fetch';
  if (job === 'bhavcopy') return use === 'prices';
  return false;
}

/** A request the ledger refused: the daily cap of its host is used up, or BSE is paused for the day after a 403. */
export class BseBudgetError extends RequestCapError {
  readonly reason: 'cap' | 'paused';
  constructor(host: string, reason: 'cap' | 'paused', message: string) {
    super(host, 0);
    this.message = message;
    this.name = 'BseBudgetError';
    this.reason = reason;
  }
}

export interface BseDayUsage {
  date: string; // IST YYYY-MM-DD
  api: number;
  www: number;
  /** The first 403 of the day, if any: BSE is paused for the rest of it. */
  blockedAt: Date | null;
  /** The job and slot that got it ("sweep 05:30"; "manual" = a `ce` command). */
  blockedBy: string | null;
}

/** The DB side (Postgres in the app, memory in tests). `reserve` counts and inserts in one serialised step. */
export interface BseRequestStore {
  reserve(r: { date: string; host: string; cap: number; url: string; job: string | null; slot: string | null }): Promise<{ id: number } | { refused: 'cap' | 'paused' }>;
  settle(id: number, status: number): Promise<void>;
  usage(date: string): Promise<BseDayUsage>;
  /** Per IST day from `from` (inclusive): the shadow-report rows. */
  days(from: string): Promise<(BseDayUsage & { bySlot: Record<string, number> })[]>;
}

/** "sweep 05:30" / "manual": how the shadow report groups requests. */
export const slotLabel = (job: string | null, slot: string | null) => (job ? `${job} ${slot?.slice(11) ?? ''}`.trim() : 'manual');

const bseHost = (err: unknown) =>
  err instanceof SourceBlockedError ? new URL(err.url).host : err instanceof SourceCoolingError || err instanceof RequestCapError ? err.host : '';

/**
 * D92: under the budget, a BSE stop (a 403, the day's pause, a cap) ends that BSE step but not the serve job, so the NSE
 * side, analyse and signals still run; the step returns false with one line. Without a budget it throws as before (D44).
 */
export async function softBse(on: boolean, what: string, run: () => Promise<boolean>, log: (m: string) => void = console.error): Promise<boolean> {
  try {
    return await run();
  } catch (err) {
    if (!on || !bseHost(err).endsWith('bseindia.com')) throw err;
    log(`${what}: BSE stopped: ${(err as Error).message}`);
    return false;
  }
}

let active: BseBudget | null = null;
/** The process's budget (set once by the CLI from config/sources.yaml); every bseClient built after it uses it. */
export const setBseBudget = (b: BseBudget | null) => {
  active = b;
};
export const activeBseBudget = () => active;

export const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

export class BseBudget implements RequestLedger {
  readonly hosts = [API_HOST, WWW_HOST];
  context: BseContext = { job: null, slot: null };
  private readonly logged = new Set<string>();
  private readonly store: BseRequestStore;
  readonly caps: { api: number; www: number };
  private readonly now: () => Date;
  private readonly log: (m: string) => void;

  constructor(store: BseRequestStore, caps: { api: number; www: number }, now: () => Date = () => new Date(), log: (m: string) => void = console.error) {
    this.store = store;
    this.caps = caps;
    this.now = now;
    this.log = log;
  }

  capFor(host: string) {
    return host === API_HOST ? this.caps.api : this.caps.www;
  }

  async reserve(host: string, url: string): Promise<number> {
    const date = istDate(this.now());
    const cap = this.capFor(host);
    const r = await this.store.reserve({ date, host, cap, url, ...this.context });
    if ('id' in r) return r.id;
    const msg = r.refused === 'paused' ? `BSE paused today (${date} IST, blocked); not sent` : `BSE daily cap reached: ${host} ${cap}/${cap} on ${date} IST; not sent`;
    const key = `${date}|${r.refused}|${r.refused === 'paused' ? '' : host}`;
    if (!this.logged.has(key)) this.log(msg); // once per day, reason and host
    this.logged.add(key);
    throw new BseBudgetError(host, r.refused, msg);
  }

  async settle(id: number, status: number): Promise<void> {
    await this.store.settle(id, status);
    if (status === 403) this.log(`BSE blocked (403): paused for the rest of ${istDate(this.now())} IST`);
  }

  usage(date = istDate(this.now())) {
    return this.store.usage(date);
  }
}

/** In-memory store for tests; one instance plays the database, so two BseBudget on it = a restart. */
export class MemoryBseRequestStore implements BseRequestStore {
  readonly rows: { id: number; at: Date; date: string; host: string; url: string; job: string | null; slot: string | null; status: number | null }[] = [];
  private readonly now: () => Date;
  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  async reserve(r: { date: string; host: string; cap: number; url: string; job: string | null; slot: string | null }) {
    const today = this.rows.filter((x) => x.date === r.date);
    if (today.some((x) => x.status === 403)) return { refused: 'paused' as const };
    if (today.filter((x) => x.host === r.host).length >= r.cap) return { refused: 'cap' as const };
    const id = this.rows.length + 1;
    this.rows.push({ id, at: this.now(), date: r.date, host: r.host, url: r.url, job: r.job, slot: r.slot, status: null });
    return { id };
  }
  async settle(id: number, status: number) {
    this.rows.find((x) => x.id === id)!.status = status;
  }
  async usage(date: string): Promise<BseDayUsage> {
    const today = this.rows.filter((x) => x.date === date);
    const block = today.find((x) => x.status === 403);
    return { date, api: today.filter((x) => x.host === API_HOST).length, www: today.filter((x) => x.host === WWW_HOST).length, blockedAt: block?.at ?? null, blockedBy: block ? slotLabel(block.job, block.slot) : null };
  }
  async days(from: string) {
    const dates = [...new Set(this.rows.filter((x) => x.date >= from).map((x) => x.date))].sort();
    return Promise.all(dates.map(async (d) => {
      const bySlot: Record<string, number> = {};
      for (const x of this.rows.filter((y) => y.date === d)) {
        const k = slotLabel(x.job, x.slot);
        bySlot[k] = (bySlot[k] ?? 0) + 1;
      }
      return { ...(await this.usage(d)), bySlot };
    }));
  }
}
