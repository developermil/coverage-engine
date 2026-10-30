import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_HOST, BseBudget, WWW_HOST } from '../src/sources/bse-budget.ts';
import { PrismaBseRequestStore } from '../src/sources/prisma-bse-request-store.ts';

// `pnpm test:db` only (D92): the BSE budget counter lives in Postgres, so a restart (new client, new store) keeps it.
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE bse_request RESTART IDENTITY');
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('BSE budget ledger on Postgres (D92)', () => {
  it('caps hold across a restart and two concurrent jobs; a 403 pauses the day; the next IST day starts at 0', async () => {
    const t = { now: new Date('2026-10-28T00:00:00Z') }; // 05:30 IST
    const budget = () => new BseBudget(new PrismaBseRequestStore(db), { api: 3, www: 5 }, () => t.now, () => {});
    const a = budget();
    a.context = { job: 'sweep', slot: '2026-10-28T05:30' };
    // two jobs race for the last api requests: exactly 3 get through
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => a.reserve(API_HOST, 'https://api.bseindia.com/x')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const restarted = budget();
    await expect(restarted.reserve(API_HOST, 'https://api.bseindia.com/x')).rejects.toMatchObject({ reason: 'cap' });
    const id = await restarted.reserve(WWW_HOST, 'https://www.bseindia.com/x.pdf');
    await restarted.settle(id, 403);
    await expect(budget().reserve(WWW_HOST, 'https://www.bseindia.com/y.pdf')).rejects.toMatchObject({ reason: 'paused' });
    expect(await restarted.usage('2026-10-28')).toMatchObject({ api: 3, www: 1, blockedBy: 'manual' });
    t.now = new Date('2026-10-28T18:31:00Z'); // 29 Oct 00:01 IST
    await budget().reserve(API_HOST, 'https://api.bseindia.com/x');
    const days = await new PrismaBseRequestStore(db).days('2026-10-28');
    expect(days.map((d) => [d.date, d.api, d.www, d.blockedAt !== null, d.bySlot])).toEqual([
      ['2026-10-28', 3, 1, true, { 'sweep 05:30': 3, manual: 1 }],
      ['2026-10-29', 1, 0, false, { manual: 1 }],
    ]);
  });

  it('D113: a no-response (status 0) pauses the IST day like a 403, also after a restart; a folded header (-1) does not', async () => {
    const t = { now: new Date('2026-11-02T00:00:19Z') }; // 05:30:19 IST
    const budget = () => new BseBudget(new PrismaBseRequestStore(db), { api: 4, www: 40 }, () => t.now, () => {});
    const a = budget();
    await a.settle(await a.reserve(API_HOST, 'https://api.bseindia.com/f'), -1);
    await a.reserve(WWW_HOST, 'https://www.bseindia.com/ok.pdf');
    await a.settle(await a.reserve(API_HOST, 'https://api.bseindia.com/x'), 0);
    await expect(budget().reserve(WWW_HOST, 'https://www.bseindia.com/y.pdf')).rejects.toThrow(/^BSE paused until 2026-11-03 00:00 IST: no response at \d\d:\d\d:\d\d IST \(manual\); not sent$/); // at = the DB clock
    expect(await budget().usage('2026-11-02')).toMatchObject({ api: 2, www: 1, pauseReason: 'no response' });
    t.now = new Date('2026-11-02T18:30:00Z'); // 3 Nov 00:00 IST
    await budget().reserve(WWW_HOST, 'https://www.bseindia.com/z.pdf');
  });
});
