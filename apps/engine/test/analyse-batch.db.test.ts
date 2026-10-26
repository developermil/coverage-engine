import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaBatchRepo } from '../src/stages/prisma-batch-repo.ts';

// `pnpm test:db` only: real Postgres, database ce_test, migrated by scripts/test-db.ts.
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE llm_batch, llm_batch_item RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('llm_batch on Postgres (D81)', () => {
  it('stores the batch id and items; open until collected; close records each item outcome', async () => {
    const repo = new PrismaBatchRepo(db);
    const item = (customId: string, documentId: number) => ({ customId, documentId, docSha256: 'a'.repeat(64), promptId: 'results_summary', promptVersion: 3, model: 'claude-sonnet-5-5', scope: 'core', layer: 'core' as const, reserveInr: 1.25 });
    await repo.save({ id: 'msgbatch_test_1', submittedAt: new Date('2026-10-27T10:00:00Z'), reserveInr: 2.5, items: [item('r0', 1), item('r1', 2)] });
    expect(await repo.open()).toEqual([{ id: 'msgbatch_test_1', submittedAt: new Date('2026-10-27T10:00:00Z'), reserveInr: 2.5, items: [item('r0', 1), item('r1', 2)] }]);
    await repo.close('msgbatch_test_1', new Map([['r0', { status: 'stored' as const }], ['r1', { status: 'failed' as const, error: 'expired' }]]));
    expect(await repo.open()).toEqual([]);
    const rows = await db.llmBatchItem.findMany({ orderBy: { id: 'asc' }, select: { customId: true, status: true, error: true } });
    expect(rows).toEqual([{ customId: 'r0', status: 'stored', error: null }, { customId: 'r1', status: 'failed', error: 'expired' }]);
    expect((await db.llmBatch.findUniqueOrThrow({ where: { id: 'msgbatch_test_1' } })).collectedAt).not.toBeNull();
  });
});
