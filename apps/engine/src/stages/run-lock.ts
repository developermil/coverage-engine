import { hostname } from 'node:os';

/** One lock for every job that sends exchange requests: two such jobs at once would each pace only themselves. */
export const EXCHANGE_LOCK = 'exchange';
const STALE_MS = 5 * 60_000;
const HEARTBEAT_MS = 60_000;
const IST_MS = 330 * 60_000;
// Locks this process holds now (pid + started_at). `ce serve` runs every job in one process, so a row with our own PID is
// stale only when it is not one of these (a crashed earlier run that had the same PID), never while a sibling job holds it.
const heldHere = new Set<string>();
const holdKey = (r: LockRow) => `${r.pid}:${r.startedAt.getTime()}`;

export interface LockRow {
  name: string;
  job: string;
  pid: number;
  host: string;
  startedAt: Date;
  heartbeatAt: Date;
}

export interface LockRepo {
  /** Inserts the row; false if a row with that name exists. */
  insert(row: LockRow): Promise<boolean>;
  get(name: string): Promise<LockRow | null>;
  /** Replaces `old` with `row` only if the stored row is still `old` (same pid + started_at); false otherwise. */
  replace(old: LockRow, row: LockRow): Promise<boolean>;
  heartbeat(row: LockRow, at: Date): Promise<void>;
  /** Deletes the row only if it is still this holder's. */
  release(row: LockRow): Promise<void>;
}

export class RunLockBusyError extends Error {
  readonly holder: LockRow;

  constructor(holder: LockRow) {
    const since = new Date(holder.startedAt.getTime() + IST_MS).toISOString().slice(0, 19).replace('T', ' ');
    super(`another ${holder.job} is running (pid ${holder.pid} since ${since} IST)`);
    this.holder = holder;
  }
}

export interface RunLock {
  /** The stale lock that was cleared to take this one, if any. */
  cleared: LockRow | null;
  release(): Promise<void>;
}

/** Whether a local process exists (signal 0 only tests; it sends nothing). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes the exchange lock or throws RunLockBusyError. A held lock is stale when its heartbeat is > 5 min old, or its
 * PID is dead on this host (a PID on another host is not checked), but never while this process holds it (D55).
 */
export async function acquireRunLock(o: {
  repo: LockRepo;
  job: string;
  pid?: number;
  host?: string;
  now?: () => Date;
  isAlive?: (pid: number) => boolean;
  heartbeatMs?: number; // 0: no heartbeat (tests)
}): Promise<RunLock> {
  const { repo, job, pid = process.pid, host = hostname(), now = () => new Date(), isAlive = pidAlive, heartbeatMs = HEARTBEAT_MS } = o;
  const t = now();
  const row: LockRow = { name: EXCHANGE_LOCK, job, pid, host, startedAt: t, heartbeatAt: t };
  let cleared: LockRow | null = null;
  if (!(await repo.insert(row))) {
    const held = await repo.get(EXCHANGE_LOCK);
    if (held) {
      const ours = held.host === host && held.pid === pid && heldHere.has(holdKey(held));
      const stale = !ours && (t.getTime() - held.heartbeatAt.getTime() > STALE_MS || (held.host === host && (held.pid === pid || !isAlive(held.pid))));
      if (!stale) throw new RunLockBusyError(held);
      if (!(await repo.replace(held, row))) throw new RunLockBusyError((await repo.get(EXCHANGE_LOCK)) ?? held);
      cleared = held;
    } else if (!(await repo.insert(row))) throw new RunLockBusyError((await repo.get(EXCHANGE_LOCK))!); // released in between
  }
  heldHere.add(holdKey(row));
  const timer = heartbeatMs > 0 ? setInterval(() => void repo.heartbeat(row, now()).catch(() => {}), heartbeatMs) : null;
  timer?.unref();
  return {
    cleared,
    async release() {
      if (timer) clearInterval(timer);
      heldHere.delete(holdKey(row));
      await repo.release(row);
    },
  };
}

/** One line for a stale lock that was cleared. */
export function staleNote(r: LockRow): string {
  return `run lock: cleared a stale lock (${r.job}, pid ${r.pid} on ${r.host}, last heartbeat ${r.heartbeatAt.toISOString()})`;
}

/** The job name for a CLI command that sends exchange requests, or null for local-only commands. */
export function exchangeJob(positionals: readonly string[]): string | null {
  const [group, cmd] = positionals;
  const key = ['discover', 'g0', 'demo', 'backfill', 'backfill-history', 'audit'].includes(group ?? '') ? group! : `${group} ${cmd}`;
  const jobs = ['discover', 'g0', 'demo', 'backfill', 'backfill-history', 'audit', 'run discover', 'run fetch', 'run xbrl', 'run xbrl-fetch', 'xbrl probe', 'run prices', 'nse list', 'nse probe', 'watchlist import', 'watchlist add'];
  return jobs.includes(key) ? key : null;
}

/** In-memory LockRepo for tests. */
export class MemoryLockRepo implements LockRepo {
  readonly rows = new Map<string, LockRow>();
  heartbeats = 0;

  async insert(row: LockRow): Promise<boolean> {
    if (this.rows.has(row.name)) return false;
    this.rows.set(row.name, { ...row });
    return true;
  }
  async get(name: string): Promise<LockRow | null> {
    const r = this.rows.get(name);
    return r ? { ...r } : null;
  }
  async replace(old: LockRow, row: LockRow): Promise<boolean> {
    if (!this.mine(old)) return false;
    this.rows.set(row.name, { ...row });
    return true;
  }
  async heartbeat(row: LockRow, at: Date): Promise<void> {
    this.heartbeats++;
    if (this.mine(row)) this.rows.get(row.name)!.heartbeatAt = at;
  }
  async release(row: LockRow): Promise<void> {
    if (this.mine(row)) this.rows.delete(row.name);
  }
  private mine(row: LockRow): boolean {
    const r = this.rows.get(row.name);
    return !!r && r.pid === row.pid && r.startedAt.getTime() === row.startedAt.getTime();
  }
}
