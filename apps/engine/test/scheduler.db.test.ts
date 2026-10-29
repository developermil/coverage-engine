import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaDigestSendRepo, sendDigestOnce } from '../src/digest/send-once.ts';
import { PgBossQueue, keyId } from '../src/scheduler/pgboss.ts';
import { JOBS, type JobStages, runJob } from '../src/scheduler/schedule.ts';
import { PrismaLockRepo } from '../src/stages/prisma-lock-repo.ts';

// `pnpm test:db` only (B-17): real pg-boss (schema pgboss) and the Prisma lock / digest rows on ce_test.
let db: PrismaClient;
let q: PgBossQueue;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE job_lock, digest RESTART IDENTITY CASCADE');
  await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS pgboss CASCADE');
  q = new PgBossQueue(url.href);
  await q.start(() => {});
}, 60_000);
afterAll(async () => {
  await q?.stop();
  await db?.$disconnect();
});

const until = async (cond: () => boolean, ms = 20_000) => {
  for (const t0 = Date.now(); !cond(); ) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
};

describe('B-17 on pg-boss + Postgres', () => {
  it('queues carry the JOBS expiry and retry settings', async () => {
    for (const [name, j] of Object.entries(JOBS)) {
      const queue = await q.boss.getQueue(name);
      expect([queue?.expireInSeconds, queue?.retryLimit], name).toEqual([j.queue.expireInSeconds, j.queue.retryLimit]);
    }
  });

  it('the same slot sent twice, and again after the job completed, gives 1 job and 1 run (0 duplicates)', async () => {
    const runs: string[] = [];
    await q.work(async (name, data) => void runs.push(`${name} ${data.slot}`));
    const key = 'discover:2026-10-26T12:30';
    const first = await q.send('discover', { slot: '2026-10-26T12:30' }, key);
    const second = await q.send('discover', { slot: '2026-10-26T12:30' }, key);
    expect(first).toBe(keyId(key));
    expect(second).toBeNull();
    await until(() => runs.length === 1);
    await new Promise((r) => setTimeout(r, 3000)); // let the completion land and any duplicate surface
    expect(await q.send('discover', { slot: '2026-10-26T12:30' }, key)).toBeNull();
    await new Promise((r) => setTimeout(r, 3000));
    expect(runs).toEqual(['discover 2026-10-26T12:30']);
    expect((await q.boss.findJobs('discover', { key })).map((j) => j.state)).toEqual(['completed']);
  }, 30_000);

  it('two exchange jobs started together in one process run one at a time under the Prisma run lock', async () => {
    let active = 0;
    let maxActive = 0;
    const step = async () => {
      maxActive = Math.max(maxActive, ++active);
      await new Promise((r) => setTimeout(r, 300));
      active--;
      return true;
    };
    const stages: JobStages = { discover: step, fetch: step, xbrl: step, extract: step, links: step, ocr: step, analyse: step, signals: step, prices: step, digest: async () => true };
    const sent: string[] = [];
    const queue = { send: async (n: string, _d: unknown, k: string) => (sent.push(`${n} ${k}`), k) };
    const lock = { pollMs: 200, waitMs: 10_000, heartbeatMs: 0 };
    const lockRepo = new PrismaLockRepo(db);
    const r = await Promise.all([
      runJob('discover', { slot: '2026-10-26T12:30' }, { stages, lockRepo, queue, lock, log: () => {} }),
      runJob('bhavcopy', { slot: '2026-10-26T07:30' }, { stages, lockRepo, queue, lock, log: () => {} }),
    ]);
    expect(r).toEqual([{ ran: true, ok: true }, { ran: true, ok: true }]);
    expect(maxActive).toBe(1);
    expect(sent).toEqual(['digest digest:2026-10-26']);
    expect(await db.jobLock.count()).toBe(0);
  }, 30_000);

  it('two concurrent digest sends for one date send 1 email (sent_email_at compare-and-set)', async () => {
    const repo = new PrismaDigestSendRepo(db);
    const emails: string[] = [];
    const go = () => sendDigestOnce({ repo, forDate: '2026-10-26', emails: async () => [{ subject: 's', html: '' }], send: async (s) => void emails.push(s), log: () => {} });
    const r = await Promise.all([go(), go(), go()]);
    expect(r.map((x) => x.sent).sort()).toEqual([0, 0, 1]);
    expect(emails).toHaveLength(1);
    expect(await db.digest.count()).toBe(1);
    expect((await db.digest.findFirst())?.sentEmailAt).not.toBeNull();
  });
});
