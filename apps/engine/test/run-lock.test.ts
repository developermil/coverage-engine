import { describe, expect, it } from 'vitest';
import { acquireRunLock, EXCHANGE_LOCK, exchangeJob, MemoryLockRepo, RunLockBusyError } from '../src/stages/run-lock.ts';
import { stopMessage } from '../src/stop.ts';

const T0 = new Date('2026-10-24T12:07:27Z'); // 17:37:27 IST
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;

describe('single-instance lock for exchange jobs (ops)', () => {
  it('a second instance refuses while the first holds the lock: "STOPPED: another fetch is running (pid N since T)"', async () => {
    const repo = new MemoryLockRepo();
    const first = await acquireRunLock({ repo, job: 'fetch', pid: 111, host: 'pc', now: () => T0, isAlive: () => true, heartbeatMs: 0 });
    const second = acquireRunLock({ repo, job: 'discover', pid: 222, host: 'pc', now: () => at(MIN), isAlive: () => true, heartbeatMs: 0 });
    const err = await second.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunLockBusyError);
    expect(stopMessage(err)).toBe('STOPPED: another fetch is running (pid 111 since 2026-10-24 17:37:27 IST)');
    expect(repo.rows.get(EXCHANGE_LOCK)!.pid).toBe(111); // the holder is untouched
    await first.release();
    expect(repo.rows.size).toBe(0);
  });

  it('after release the next instance gets the lock', async () => {
    const repo = new MemoryLockRepo();
    await (await acquireRunLock({ repo, job: 'fetch', pid: 111, host: 'pc', now: () => T0, isAlive: () => true, heartbeatMs: 0 })).release();
    const next = await acquireRunLock({ repo, job: 'discover', pid: 222, host: 'pc', now: () => at(MIN), isAlive: () => true, heartbeatMs: 0 });
    expect(next.cleared).toBeNull();
    expect(repo.rows.get(EXCHANGE_LOCK)).toMatchObject({ job: 'discover', pid: 222 });
  });

  it('a lock whose PID is dead on this host is stale: cleared and taken', async () => {
    const repo = new MemoryLockRepo();
    await acquireRunLock({ repo, job: 'fetch', pid: 111, host: 'pc', now: () => T0, isAlive: () => true, heartbeatMs: 0 }); // killed without release
    const next = await acquireRunLock({ repo, job: 'fetch', pid: 222, host: 'pc', now: () => at(MIN), isAlive: (p) => p !== 111, heartbeatMs: 0 });
    expect(next.cleared).toMatchObject({ pid: 111, job: 'fetch' });
    expect(repo.rows.get(EXCHANGE_LOCK)!.pid).toBe(222);
  });

  it('a heartbeat older than 5 min is stale even if the PID looks alive (or lives on another host)', async () => {
    const repo = new MemoryLockRepo();
    await acquireRunLock({ repo, job: 'demo', pid: 111, host: 'other', now: () => T0, isAlive: () => true, heartbeatMs: 0 });
    const busy = await acquireRunLock({ repo, job: 'fetch', pid: 222, host: 'pc', now: () => at(5 * MIN), isAlive: () => true, heartbeatMs: 0 }).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(RunLockBusyError); // exactly 5 min: still fresh
    const next = await acquireRunLock({ repo, job: 'fetch', pid: 222, host: 'pc', now: () => at(5 * MIN + 1), isAlive: () => true, heartbeatMs: 0 });
    expect(next.cleared).toMatchObject({ pid: 111 });
  });

  it('on another host a dead-looking PID is not trusted; only the heartbeat counts', async () => {
    const repo = new MemoryLockRepo();
    await acquireRunLock({ repo, job: 'fetch', pid: 111, host: 'other', now: () => T0, isAlive: () => true, heartbeatMs: 0 });
    const busy = await acquireRunLock({ repo, job: 'fetch', pid: 222, host: 'pc', now: () => at(MIN), isAlive: () => false, heartbeatMs: 0 }).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(RunLockBusyError);
  });

  it('the heartbeat keeps a long run fresh, and release stops it', async () => {
    const repo = new MemoryLockRepo();
    let now = T0;
    const lock = await acquireRunLock({ repo, job: 'fetch', pid: 111, host: 'pc', now: () => now, isAlive: () => true, heartbeatMs: 5 });
    now = at(10 * MIN);
    await new Promise((r) => setTimeout(r, 30));
    expect(repo.rows.get(EXCHANGE_LOCK)!.heartbeatAt).toEqual(now);
    const busy = await acquireRunLock({ repo, job: 'fetch', pid: 222, host: 'pc', now: () => at(12 * MIN), isAlive: () => true, heartbeatMs: 0 }).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(RunLockBusyError);
    await lock.release();
    const beats = repo.heartbeats;
    await new Promise((r) => setTimeout(r, 30));
    expect(repo.heartbeats).toBe(beats);
  });

  it('release by a process that lost the lock does not remove the new holder', async () => {
    const repo = new MemoryLockRepo();
    const old = await acquireRunLock({ repo, job: 'fetch', pid: 111, host: 'pc', now: () => T0, isAlive: () => true, heartbeatMs: 0 });
    await acquireRunLock({ repo, job: 'fetch', pid: 222, host: 'pc', now: () => at(6 * MIN), isAlive: () => true, heartbeatMs: 0 });
    await old.release();
    expect(repo.rows.get(EXCHANGE_LOCK)!.pid).toBe(222);
  });

  it('two instances clearing the same stale lock: only one wins', async () => {
    const repo = new MemoryLockRepo();
    await acquireRunLock({ repo, job: 'fetch', pid: 111, host: 'pc', now: () => T0, isAlive: () => true, heartbeatMs: 0 });
    const opts = (pid: number) => ({ repo, job: 'fetch', pid, host: 'pc', now: () => at(6 * MIN), isAlive: () => true, heartbeatMs: 0 });
    const results = await Promise.allSettled([acquireRunLock(opts(222)), acquireRunLock(opts(333))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(RunLockBusyError);
  });

  it('every command that sends exchange requests takes the lock; local-only commands do not', () => {
    const takes = [
      ['discover'], ['run', 'discover'], ['run', 'fetch'], ['run', 'xbrl'], ['run', 'prices'], ['g0'], ['nse', 'list'], ['nse', 'probe'],
      ['watchlist', 'import'], ['watchlist', 'add'], ['demo'], ['backfill'], ['audit'],
    ];
    for (const p of takes) expect(exchangeJob(p), p.join(' ')).toBe(p.join(' '));
    for (const p of [['dedupe'], ['run', 'valuation'], ['run', 'extract'], ['run', 'analyse'], ['run', 'signals'], ['digest'], ['watchlist', 'list'], ['watchlist', 'load'], ['watchlist', 'rm'], ['eval'], ['eval', 'draft']]) expect(exchangeJob(p), p.join(' ')).toBeNull();
  });
});
