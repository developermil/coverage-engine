import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadPreviousDigests } from '../src/digest/repeats.ts';
import { feedbackReportFrom, importFeedback, PrismaFeedbackRepo } from '../src/feedback/store.ts';

// `pnpm test:db` only: D120 card_feedback (migration, unique batch, idempotent re-import) and D119's previous-digest lookup.
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE digest, card_feedback, stock RESTART IDENTITY CASCADE');
  const tenants = (list: { symbol: string; score: number; firstShown: string; types: string[] }[]) => ({ tenants: { t1: { cards: list.length, checklistUpdates: 0, overflow: 0, list }, t2: { cards: 0, checklistUpdates: 0, overflow: 0, list: [] } } });
  await db.digest.create({ data: { forDate: new Date('2026-11-01T00:00:00Z'), sentEmailAt: new Date('2026-11-01T02:40:00Z'), nCards: 1,
    footer: tenants([{ symbol: 'SBIN', score: 6.5, firstShown: '2026-10-31', types: ['asset_quality_shift'] }]) } });
  await db.digest.create({ data: { forDate: new Date('2026-11-02T00:00:00Z'), sentEmailAt: new Date('2026-11-02T02:40:00Z'), nCards: 2,
    footer: tenants([{ symbol: 'HDFCBANK', score: 9, firstShown: '2026-11-02', types: ['nii_shift', 'tone_shift'] }, { symbol: 'SBIN', score: 6, firstShown: '2026-10-31', types: ['asset_quality_shift'] }]) } });
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('D120 card_feedback in Postgres', () => {
  const reply = 'Subject: Re: Prebell feedback 2026-11-02\r\nHDFCBANK: yes\r\nSBIN: 👎\r\nTCS: Y\r\n> SBIN: Y\r\n';
  it('import, re-import adds 0 rows, report counts', async () => {
    const repo = new PrismaFeedbackRepo(db);
    const a = await importFeedback({ repo, text: reply, tenant: 't1' });
    expect(a).toMatchObject({ date: '2026-11-02', tenant: 't1', inserted: 2, unknown: ['TCS: Y'], unreadable: [] });
    const b = await importFeedback({ repo, text: reply, tenant: 't1' });
    expect(b.inserted).toBe(0);
    expect(await db.cardFeedback.count()).toBe(2);
    await expect(importFeedback({ repo, text: reply })).rejects.toThrow(/pass --tenant/);
    const report = await feedbackReportFrom(repo);
    expect(report).toContain('| 2026-11-02 | t1 | HDFCBANK | 1 | 0 |');
    expect(report).toContain('| asset_quality_shift | 0 | 1 |');
  });
  it('D119: the previous sent digest per tenant from the rows', async () => {
    const prev = await loadPreviousDigests(db, '2026-11-03');
    expect(prev.get('t1')).toMatchObject({ date: '2026-11-02', cards: [{ symbol: 'HDFCBANK', score: 9 }, { symbol: 'SBIN', score: 6 }] });
    expect((await loadPreviousDigests(db, '2026-11-02')).get('t1')?.date).toBe('2026-11-01');
  });
});
