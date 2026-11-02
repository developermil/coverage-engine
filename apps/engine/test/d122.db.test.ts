import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countBacklog } from '../src/analyse/backlog.ts';
import { loadDigestData, loadSpend } from '../src/digest/prisma-repo.ts';
import { PrismaExtractRepo } from '../src/stages/prisma-extract-repo.ts';

// `pnpm test:db` only. S48 / D122 (1) backlog, (2) discovered per stock, (4) scenario spend, (7) retry-failed reset.
let db: PrismaClient;
const NOW = new Date('2026-11-02T02:00:00Z'); // 07:30 IST
const PDF = (id: string) => `https://nsearchives.nseindia.com/corporate/${id}.pdf`;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, document, extraction, metric, job_run, signal, digest, analysis, llm_spend_daily, scenario RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('D122 (1): one backlog count for the run log and the digest footer', () => {
  it('counts only analysable doc types; a duplicate (dup_of_id) or an OTHER document does not count', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE000000001', name: 'A Limited', nseSymbol: 'AAA' } });
    const doc = (id: string, docType: 'RESULTS' | 'OTHER', status: 'extracted' | 'analysed', dupOfId?: number) => db.document.create({
      data: { stockId: stock.id, source: 'nse', sourceId: id, docType, url: PDF(id), filedAt: new Date('2026-11-01T10:00:00Z'), discoveredAt: new Date('2026-11-01T20:00:00Z'),
        sha256: id.padEnd(64, '0'), status, ...(dupOfId && { dupOfId }), extraction: { create: { textRef: 'x', needsOcr: false } } },
    });
    const first = await doc('r1', 'RESULTS', 'extracted'); // waiting for analysis: counts
    await doc('r2', 'RESULTS', 'extracted', first.id); // linked copy (D91): analyse skips it
    await doc('o1', 'OTHER', 'extracted'); // no prompt analyses OTHER (#2783's case)
    await doc('o2', 'OTHER', 'extracted');
    await doc('r3', 'RESULTS', 'analysed');
    const types = ['RESULTS', 'TRANSCRIPT', 'INVESTOR_PPT'] as const;
    const { footer } = await loadDigestData(db, { forDate: '2026-11-02', now: NOW, capInr: 200, skippedPrompts: [], staleDays: 100, analysedDocTypes: [...types] });
    expect(await countBacklog(db, [...types], NOW)).toBe(1);
    expect(footer.backlog).toBe(1);
    // D122 (2): discovered per stock, so a tenant footer counts only its own stocks
    expect(footer.discoveredBySymbol).toEqual({ AAA: 5 });
  });
});

describe('D122 (4): the spend read after scenario_writer ran includes it', () => {
  it('loadSpend: the day total and the scenario part (rows created that IST day)', async () => {
    await db.llmSpendDaily.create({ data: { date: new Date('2026-11-02T00:00:00Z'), costInr: 46.52 } });
    await db.scenario.create({ data: { stock: 'AAA', signalIds: '1', promptId: 'scenario_writer', promptVersion: 1, model: 'm', output: {}, tokensIn: 1, tokensOut: 1, costInr: 5.8, createdAt: new Date('2026-11-02T01:00:00Z') } });
    await db.scenario.create({ data: { stock: 'AAA', signalIds: '2', promptId: 'scenario_writer', promptVersion: 1, model: 'm', output: {}, tokensIn: 1, tokensOut: 1, costInr: 9, createdAt: new Date('2026-11-01T12:00:00Z') } }); // 1 Nov IST
    expect(await loadSpend(db, '2026-11-02')).toEqual({ spendInr: 46.52, scenarioInr: 5.8 });
  });
});

describe('D122 (7): retry-failed resets only extraction failures', () => {
  it('a failed document without an extraction row goes back to fetched; one with an extraction row (failed in analyse) does not', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE000000002', name: 'B Limited', nseSymbol: 'BBB' } });
    const a = await db.document.create({ data: { stockId: stock.id, source: 'nse', sourceId: 'f1', docType: 'RESULTS', url: PDF('f1'), filedAt: NOW, sha256: 'f1'.padEnd(64, '0'), blobPath: 'f1', status: 'failed', error: 'Invalid Root reference.' } });
    const b = await db.document.create({ data: { stockId: stock.id, source: 'nse', sourceId: 'f2', docType: 'RESULTS', url: PDF('f2'), filedAt: NOW, sha256: 'f2'.padEnd(64, '0'), blobPath: 'f2', status: 'failed', error: 'schema invalid', extraction: { create: { textRef: 'x', needsOcr: false } } } });
    expect(await new PrismaExtractRepo(db).resetFailed()).toEqual([a.id]);
    const rows = await db.document.findMany({ where: { id: { in: [a.id, b.id] } }, orderBy: { id: 'asc' } });
    expect(rows.map((r) => r.status)).toEqual(['fetched', 'failed']);
  });
});
