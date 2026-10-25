import { createHash } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { JOBS, type JobName, type JobQueue, type SlotData } from './schedule.ts';

const NAMES = Object.keys(JOBS) as JobName[];

/**
 * pg-boss behind the JobQueue interface (B-17, D55). One queue per job with the JOBS options (expiry longer than the job's
 * longest run, so pg-boss never starts a second run of a stage still going). A job's id is derived from its slot key, so
 * the same slot sent twice (two schedulers, a re-fired cron) hits pg-boss's ON CONFLICT DO NOTHING and send returns null,
 * whatever state the first job is in, for as long as its row is kept (deleteAfterSeconds, 7 days by default).
 */
export class PgBossQueue implements JobQueue {
  readonly boss: PgBoss;

  constructor(connectionString: string) {
    this.boss = new PgBoss({ connectionString, schema: 'pgboss' });
  }

  async start(log: (m: string) => void = console.error): Promise<void> {
    this.boss.on('error', (err) => log(`pg-boss: ${err instanceof Error ? err.message : String(err)}`));
    await this.boss.start();
    const have = new Set((await this.boss.getQueues(NAMES)).map((q) => q.name));
    for (const name of NAMES) {
      if (have.has(name)) await this.boss.updateQueue(name, JOBS[name].queue);
      else await this.boss.createQueue(name, JOBS[name].queue);
    }
  }

  send(name: JobName, data: SlotData, key: string): Promise<string | null> {
    return this.boss.send(name, data, { id: keyId(key), singletonKey: key });
  }

  /** One worker per queue, one job at a time; the handler's throw fails the job (retried only per JOBS[name].queue). */
  async work(handler: (name: JobName, data: SlotData) => Promise<unknown>): Promise<void> {
    for (const name of NAMES) {
      await this.boss.work<SlotData>(name, { batchSize: 1 }, async ([job]) => {
        if (job) await handler(name, job.data);
      });
    }
  }

  stop(): Promise<void> {
    return this.boss.stop({ graceful: true });
  }
}

/** A stable UUID (v5 layout, SHA-1) for a slot key. */
export function keyId(key: string): string {
  const h = createHash('sha1').update(`coverage-engine:${key}`).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
