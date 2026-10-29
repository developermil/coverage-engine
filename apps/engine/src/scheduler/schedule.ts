import { RunLockBusyError, type LockRepo, type RunLock, acquireRunLock } from '../stages/run-lock.ts';

/**
 * B-17 / D55: the daily cycle (D31). node-cron fires in Asia/Kolkata and only enqueues; pg-boss workers run the jobs.
 *   05:30 sweep     nightly discover → fetch → xbrl → extract → links → ocr → analyse → signals (for the 07:30 digest)
 *   12:30 discover  daytime discover → fetch → xbrl → extract → links (no LLM spend)
 *   18:30 discover  same
 *   07:30 bhavcopy  prices, then enqueues the digest for that IST date
 *         digest    build + send once per date
 */
export const TIMEZONE = 'Asia/Kolkata';
export type JobName = 'sweep' | 'discover' | 'bhavcopy' | 'digest';

export const SCHEDULE: readonly { cron: string; job: JobName }[] = [
  { cron: '30 5 * * *', job: 'sweep' },
  { cron: '30 12 * * *', job: 'discover' },
  { cron: '30 18 * * *', job: 'discover' },
  { cron: '30 7 * * *', job: 'bhavcopy' },
];

/**
 * Per job: the longest run we allow for (`maxRunMin`, waiting for the run lock included) and the pg-boss queue options.
 * pg-boss retries a job that stays active past `expireInSeconds` (default 15 min), which would start a second run of a
 * stage that is still going; every expiry here is longer than its job's longest run, so that never happens (D55).
 * Exchange jobs are not retried: discover is incremental, so the next slot picks up what a failed one missed.
 */
export const JOBS: Record<JobName, { maxRunMin: number; exchange: boolean; queue: { expireInSeconds: number; retryLimit: number; retryDelay: number } }> = {
  sweep: { maxRunMin: 180, exchange: true, queue: { expireInSeconds: 4 * 3600, retryLimit: 0, retryDelay: 0 } },
  discover: { maxRunMin: 60, exchange: true, queue: { expireInSeconds: 2 * 3600, retryLimit: 0, retryDelay: 0 } },
  bhavcopy: { maxRunMin: 60, exchange: true, queue: { expireInSeconds: 2 * 3600, retryLimit: 0, retryDelay: 0 } },
  digest: { maxRunMin: 15, exchange: false, queue: { expireInSeconds: 3600, retryLimit: 2, retryDelay: 300 } },
};
/** How long an exchange job waits for the run lock held by another job (e.g. a long sweep) before it gives up. */
export const LOCK_WAIT_MS = 30 * 60_000;
const LOCK_POLL_MS = 60_000;

export interface SlotData {
  slot: string; // IST "YYYY-MM-DDTHH:MM", the time the cron fired
}

export interface JobQueue {
  /** Enqueue unless a job with this key was already sent (pg-boss: the job id is derived from the key); null when refused. */
  send(name: JobName, data: SlotData, key: string): Promise<string | null>;
}

export interface CronLike {
  schedule(expr: string, fn: () => void | Promise<void>, opts: { timezone: string; name: string }): { stop(): void | Promise<void> };
}

/** IST "YYYY-MM-DDTHH:MM" of an instant. */
export function istSlot(at: Date): string {
  return new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 16);
}

/** One cron per SCHEDULE row; each tick enqueues its job keyed by job + IST slot, so a second scheduler adds nothing. */
export function startScheduler(o: { cron: CronLike; queue: JobQueue; now?: () => Date; log?: (m: string) => void }): { stop(): Promise<void> } {
  const { now = () => new Date(), log = console.error } = o;
  const tasks = SCHEDULE.map(({ cron, job }) =>
    o.cron.schedule(
      cron,
      async () => {
        const slot = istSlot(now());
        const id = await o.queue.send(job, { slot }, `${job}:${slot}`).catch((err: unknown) => {
          log(`scheduler: ${job} ${slot} not enqueued: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        log(`scheduler: ${job} ${slot} ${id ? `enqueued ${id}` : 'already enqueued (skipped)'}`);
      },
      { timezone: TIMEZONE, name: `${job} ${cron}` },
    ),
  );
  return {
    async stop() {
      for (const t of tasks) await t.stop();
    },
  };
}

export interface JobStages {
  /** D92: called by each exchange job once it holds the run lock, with its name and IST slot (the BSE budget gates and logs by it). */
  begin?: (name: JobName, slot: string) => void;
  /** D35 discover (NSE primary + BSE cross-check), incremental from the stored marks. */
  discover: () => Promise<boolean>;
  fetch: () => Promise<boolean>;
  /** B-07b: results XBRL of the new RESULTS filings (NSE list, else BSE). */
  xbrl: () => Promise<boolean>;
  extract: () => Promise<boolean>;
  /** B-11b (D23): transcript link letters → the one printed PDF, fetched and extracted. */
  links: () => Promise<boolean>;
  /** D112: local OCR of new needs_ocr documents, before analyse; stops at 07:15 IST so the digest is never late. */
  ocr: () => Promise<boolean>;
  analyse: () => Promise<boolean>;
  signals: () => Promise<boolean>;
  prices: () => Promise<boolean>;
  /** Builds and sends the digest for an IST date, once (sendDigestOnce). */
  digest: (date: string) => Promise<boolean>;
}

const CHAINS: Record<Exclude<JobName, 'digest'>, Exclude<keyof JobStages, 'digest' | 'begin'>[]> = {
  sweep: ['discover', 'fetch', 'xbrl', 'extract', 'links', 'ocr', 'analyse', 'signals'],
  discover: ['discover', 'fetch', 'xbrl', 'extract', 'links'],
  bhavcopy: ['prices'],
};

/** Takes the run lock (D36), waiting up to `waitMs` while another job holds it; null when it stays busy. */
export async function acquireWhenFree(o: {
  repo: LockRepo;
  job: string;
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  heartbeatMs?: number;
}): Promise<RunLock | null> {
  const { waitMs = LOCK_WAIT_MS, pollMs = LOCK_POLL_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = o;
  for (let waited = 0; ; waited += pollMs) {
    try {
      return await acquireRunLock({ repo: o.repo, job: o.job, now: o.now, heartbeatMs: o.heartbeatMs });
    } catch (err) {
      if (!(err instanceof RunLockBusyError) || waited + pollMs > waitMs) {
        if (err instanceof RunLockBusyError) return null;
        throw err;
      }
    }
    await sleep(pollMs);
  }
}

/**
 * The pg-boss handler body for one job. Exchange jobs run under the run lock; a job that cannot get it within LOCK_WAIT_MS
 * is skipped (logged, not retried: the next slot catches up). Stages run in order like `ce backfill` (D44): a stage that
 * returns false had per-document failures and the chain goes on; a thrown stage-level error stops the chain. The bhavcopy
 * job enqueues the digest for its IST date afterwards, also when prices failed or were skipped, so the digest still goes out.
 */
export async function runJob(
  name: JobName,
  data: SlotData,
  o: { stages: JobStages; lockRepo: LockRepo; queue: JobQueue; log?: (m: string) => void; lock?: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; heartbeatMs?: number } },
): Promise<{ ran: boolean; ok: boolean }> {
  const { log = console.error } = o;
  const date = data.slot.slice(0, 10);
  if (name === 'digest') return { ran: true, ok: await o.stages.digest(date) };
  const digestAfter = () => (name === 'bhavcopy' ? o.queue.send('digest', { slot: data.slot }, `digest:${date}`) : null);
  const lock = await acquireWhenFree({ repo: o.lockRepo, job: `serve ${name}`, ...o.lock });
  if (!lock) {
    log(`${name} ${data.slot}: skipped, the run lock stayed busy for ${(o.lock?.waitMs ?? LOCK_WAIT_MS) / 60_000} min`);
    await digestAfter();
    return { ran: false, ok: false };
  }
  let ok = true;
  let stageError: unknown;
  o.stages.begin?.(name, data.slot); // under the lock: no other exchange job is running
  try {
    for (const s of CHAINS[name]) ok = (await o.stages[s]()) && ok;
  } catch (err) {
    stageError = err;
    ok = false;
    log(`${name} ${data.slot}: stopped: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await lock.release();
  }
  await digestAfter();
  if (stageError) throw stageError;
  return { ran: true, ok };
}
