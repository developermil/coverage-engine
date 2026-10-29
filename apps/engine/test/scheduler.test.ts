import cron from 'node-cron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryDigestSendRepo, sendDigestOnce } from '../src/digest/send-once.ts';
import { JOBS, type JobName, type JobQueue, type JobStages, LOCK_WAIT_MS, SCHEDULE, type SlotData, istSlot, runJob, startScheduler } from '../src/scheduler/schedule.ts';
import { MemoryLockRepo } from '../src/stages/run-lock.ts';

const H = 3600_000;
const DAY_START = new Date('2026-10-26T00:00:00+05:30');
const EXCHANGE_STAGES = ['discover', 'fetch', 'xbrl', 'extract', 'links', 'ocr', 'analyse', 'signals', 'prices'] as const;

/** pg-boss stand-in: a key sent once is refused for the rest of the test (pg-boss: same job id); jobs start at once. */
class MemoryQueue implements JobQueue {
  readonly sent: { name: JobName; slot: string }[] = [];
  readonly refused: string[] = [];
  readonly running: Promise<unknown>[] = [];
  private readonly keys = new Set<string>();
  handler: (name: JobName, data: SlotData) => Promise<unknown> = async () => {};

  async send(name: JobName, data: SlotData, key: string): Promise<string | null> {
    if (this.keys.has(key)) {
      this.refused.push(key);
      return null;
    }
    this.keys.add(key);
    this.sent.push({ name, slot: data.slot });
    this.running.push(this.handler(name, data).catch(() => undefined));
    return String(this.sent.length);
  }
}

function harness(o: { stageMs?: Partial<Record<keyof JobStages, number>>; throwIn?: keyof JobStages } = {}) {
  const queue = new MemoryQueue();
  const lockRepo = new MemoryLockRepo();
  const digests = new MemoryDigestSendRepo();
  const calls: { stage: keyof JobStages; at: string }[] = [];
  const begun: string[] = [];
  const emails: string[] = [];
  const logs: string[] = [];
  let active = 0;
  let maxActive = 0;
  // Each exchange stage records when it started and how many exchange stages were running at that moment.
  const step = (stage: (typeof EXCHANGE_STAGES)[number]) => async () => {
    calls.push({ stage, at: istSlot(new Date()) });
    maxActive = Math.max(maxActive, ++active);
    try {
      if (o.throwIn === stage) throw new Error(`${stage} blocked`);
      const ms = o.stageMs?.[stage] ?? 0;
      if (ms) await new Promise((r) => setTimeout(r, ms));
      return true;
    } finally {
      active--;
    }
  };
  const stages: JobStages = {
    ...(Object.fromEntries(EXCHANGE_STAGES.map((s) => [s, step(s)])) as Omit<JobStages, 'digest' | 'begin'>),
    begin: (name, slot) => void begun.push(`${name} ${slot.slice(11)}`),
    digest: async (date) => {
      calls.push({ stage: 'digest', at: istSlot(new Date()) });
      await sendDigestOnce({ repo: digests, forDate: date, emails: async () => [{ subject: `digest ${date}`, html: '<p/>' }], send: async (s) => void emails.push(s), log: (m) => logs.push(m) });
      return true;
    },
  };
  queue.handler = (name, data) => runJob(name, data, { stages, lockRepo, queue, log: (m) => logs.push(m), lock: { heartbeatMs: 0 } });
  const count = (stage: keyof JobStages) => calls.filter((c) => c.stage === stage).length;
  const at = (stage: keyof JobStages) => calls.filter((c) => c.stage === stage).map((c) => c.at.slice(11));
  const jobs = (name: JobName) => queue.sent.filter((s) => s.name === name).map((s) => s.slot.slice(11));
  return { queue, lockRepo, calls, emails, logs, count, at, jobs, begun, maxActive: () => maxActive };
}

describe('B-17 scheduler: one simulated IST day (fake clock, real node-cron)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(DAY_START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const day = async (h: ReturnType<typeof harness>, schedulers = 1) => {
    const s = Array.from({ length: schedulers }, () => startScheduler({ cron, queue: h.queue, log: (m) => h.logs.push(m) }));
    await vi.advanceTimersByTimeAsync(24 * H);
    await Promise.all(h.queue.running);
    for (const x of s) await x.stop();
  };

  it('triggers 1 sweep (05:30), 2 daytime discovers (12:30, 18:30), 1 bhavcopy and 1 digest (07:30); 1 email', async () => {
    const h = harness();
    await day(h);
    expect({ sweep: h.jobs('sweep'), discover: h.jobs('discover'), bhavcopy: h.jobs('bhavcopy'), digest: h.jobs('digest') }).toEqual({
      sweep: ['05:30'], discover: ['12:30', '18:30'], bhavcopy: ['07:30'], digest: ['07:30'],
    });
    expect(h.queue.sent).toHaveLength(5);
    // stage runs: discover = 1 in the sweep + 2 daytime; the LLM stages only in the nightly sweep
    expect((['discover', 'fetch', 'xbrl', 'extract', 'links', 'ocr', 'analyse', 'signals', 'prices', 'digest'] as const).map((s) => h.count(s))).toEqual([3, 3, 3, 3, 3, 1, 1, 1, 1, 1]);
    expect(h.at('discover')).toEqual(['05:30', '12:30', '18:30']);
    expect(h.emails).toEqual(['digest 2026-10-26']);
    expect(h.lockRepo.rows.size).toBe(0); // every lock released
    // D92: each exchange job tells the stages its name and slot once it holds the lock (the BSE budget gates and logs by it)
    expect(h.begun).toEqual(['sweep 05:30', 'bhavcopy 07:30', 'discover 12:30', 'discover 18:30']);
  });

  it('two schedulers on one queue (two `ce serve`): the same 5 jobs, 4 slot keys refused, 0 duplicate runs', async () => {
    const h = harness();
    await day(h, 2);
    expect(h.queue.sent).toHaveLength(5);
    expect(h.queue.refused.sort()).toEqual(['bhavcopy:2026-10-26T07:30', 'discover:2026-10-26T12:30', 'discover:2026-10-26T18:30', 'sweep:2026-10-26T05:30']);
    expect([h.count('discover'), h.count('prices'), h.count('digest'), h.emails.length]).toEqual([3, 1, 1, 1]);
  });

  it('D36 lock: a sweep still running at 07:30 makes bhavcopy wait; never 2 exchange stages at once; digest after prices', async () => {
    const h = harness({ stageMs: { analyse: 2 * H + 10 * 60_000 } }); // sweep 05:30 → 07:40
    await day(h);
    expect(h.maxActive()).toBe(1);
    expect([h.at('signals'), h.at('prices'), h.at('digest')]).toEqual([['07:40'], ['07:40'], ['07:40']]); // the 1-min lock poll at 07:40
    const i = h.calls.findIndex((c) => c.stage === 'signals');
    expect(h.calls.slice(i, i + 3).map((c) => c.stage)).toEqual(['signals', 'prices', 'digest']); // the sweep's last stage, then bhavcopy, then the digest
    expect([h.count('prices'), h.count('digest')]).toEqual([1, 1]);
  });

  it('a job that cannot get the lock within LOCK_WAIT_MS is skipped, not retried (0 duplicate runs); the digest still goes', async () => {
    const h = harness({ stageMs: { analyse: 3 * H } }); // sweep 05:30 → 08:30; bhavcopy gives up at 08:00
    await day(h);
    expect(h.count('prices')).toBe(0);
    expect(h.logs.some((l) => /bhavcopy 2026-10-26T07:30: skipped, the run lock stayed busy for 30 min/.test(l))).toBe(true);
    expect(h.jobs('digest')).toEqual(['07:30']);
    expect(h.emails).toHaveLength(1);
  });

  it('a stage-level error stops that chain and releases the lock; the next slots run', async () => {
    const h = harness({ throwIn: 'fetch' });
    await day(h);
    expect([h.count('discover'), h.count('fetch'), h.count('extract'), h.count('analyse')]).toEqual([3, 3, 0, 0]);
    expect(h.lockRepo.rows.size).toBe(0);
    expect(h.logs.filter((l) => /stopped: fetch blocked/.test(l))).toHaveLength(3);
  });
});

describe('B-17 job settings', () => {
  it("every pg-boss expiry is longer than its job's longest run, which covers the lock wait; exchange jobs are not retried", () => {
    for (const [name, j] of Object.entries(JOBS)) {
      expect(j.queue.expireInSeconds, name).toBeGreaterThan(j.maxRunMin * 60);
      if (j.exchange) expect(j.maxRunMin * 60_000, name).toBeGreaterThan(LOCK_WAIT_MS);
      if (j.exchange) expect(j.queue.retryLimit, name).toBe(0);
    }
    expect(SCHEDULE.map((s) => `${s.cron} ${s.job}`)).toEqual(['30 5 * * * sweep', '30 12 * * * discover', '30 18 * * * discover', '30 7 * * * bhavcopy']);
  });

  it('istSlot is the IST wall clock', () => {
    expect(istSlot(new Date('2026-10-26T00:00:00Z'))).toBe('2026-10-26T05:30');
  });
});

describe('B-17 idempotent digest send', () => {
  it('sending twice for the same date sends 1 email; another date sends its own', async () => {
    const repo = new MemoryDigestSendRepo();
    const sent: string[] = [];
    const go = (d: string) => sendDigestOnce({ repo, forDate: d, emails: async () => [{ subject: d, html: '' }], send: async (s) => void sent.push(s), log: () => {} });
    expect([(await go('2026-10-26')).sent, (await go('2026-10-26')).sent, (await go('2026-10-27')).sent]).toEqual([1, 0, 1]);
    expect(sent).toEqual(['2026-10-26', '2026-10-27']);
  });

  it('a send that fails before any email went out releases the claim, so the retry sends exactly 1', async () => {
    const repo = new MemoryDigestSendRepo();
    let fail = true;
    const sent: string[] = [];
    const send = async (s: string) => {
      if (fail) throw new Error('smtp down');
      sent.push(s);
    };
    const go = () => sendDigestOnce({ repo, forDate: '2026-10-26', emails: async () => [{ subject: 'x', html: '' }], send, log: () => {} });
    await expect(go()).rejects.toThrow('smtp down');
    fail = false;
    await go();
    await go();
    expect(sent).toEqual(['x']);
  });
});
