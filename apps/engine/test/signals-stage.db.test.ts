import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';
import { loadSignalsConfig } from '../src/signals/pat-surprise.ts';
import { runSignals } from '../src/stages/signals.ts';
import { PrismaSignalsRepo } from '../src/stages/prisma-signals-repo.ts';

// `pnpm test:db` only: real Postgres, database ce_test, migrated by scripts/test-db.ts (includes the dedupe_key migration).
let db: PrismaClient;
let blobDir: string;
let blobs: LocalBlobStore;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, document, extraction, analysis, metric, signal, job_run RESTART IDENTITY CASCADE');
  blobDir = mkdtempSync(join(tmpdir(), 'ce-blobs-'));
  blobs = new LocalBlobStore(blobDir);
});
afterAll(async () => {
  await db?.$disconnect();
  if (blobDir) rmSync(blobDir, { recursive: true, force: true });
});

const PAGES = ['[page 1] Outcome of Board Meeting', 'Underlying volume growth of 4%. We expect demand to recover gradually in rural markets, supported by good monsoon.'];
const qual = (quote: string) => ({ type: 'demand_inflection', direction: 'positive', severity: 3, summary: 'rural demand', evidence_page: 2, evidence_quote: quote });

describe('signals stage on Postgres (B-16c done_when)', () => {
  it('qual via the matcher, quant from XBRL only; a re-run inserts 0 rows (UNIQUE dedupe_key)', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE030A01027', name: 'Hindustan Unilever Limited', nseSymbol: 'HINDUNILVR', bseCode: '500696' } });
    const json = Buffer.from(JSON.stringify(PAGES));
    const { path: textRef } = await blobs.put(createHash('sha256').update(json).digest('hex'), json);
    const sha = 'a'.repeat(64);
    const doc = (sourceId: string) =>
      db.document.create({ data: { stockId: stock.id, source: 'bse', sourceId, docType: 'RESULTS', url: `https://example.test/${sourceId}.pdf`, filedAt: new Date('2026-10-22T12:00:00Z'), sha256: sha, status: 'analysed', extraction: { create: { textRef } } } });
    const d1 = await doc('r1');
    await doc('r2'); // same bytes (D21): one signal, not two
    const analysis = (promptVersion: number, qualSignals: object[]) =>
      db.analysis.create({ data: { documentId: d1.id, docSha256: sha, promptId: 'results_summary', promptVersion, model: 'claude-sonnet-5-5', output: { headline: 'PAT up 300 %', pat_growth: 3, qual_signals: qualSignals }, tokensIn: 1, tokensOut: 1, costInr: 0 } });
    await analysis(1, [qual('We expect demand to recover gradually in rural markets, supported by good monsoon.')]); // superseded by v2
    await analysis(2, [qual('We expect demand to recover gradually in rural markets, supported by good monsoon.'), qual('We raise our full year margin guidance to 25 percent today.')]);
    const metric = (periodEnd: string, value: number, method: 'xbrl' | 'llm') =>
      db.metric.create({ data: { stockId: stock.id, periodEnd: new Date(`${periodEnd}T00:00:00Z`), metricName: 'pat_owners', value, unit: 'INR', method } });
    await metric('2026-09-30', 1100e7, 'xbrl');
    await metric('2025-09-30', 1000e7, 'xbrl'); // +10 % from XBRL: no pat_surprise
    await metric('2025-12-31', 9000e7, 'llm'); // an LLM number that would be +800 %: must not fire

    const repo = new PrismaSignalsRepo(db, blobs);
    const r1 = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    const n1 = await db.signal.count();
    const r2 = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    const n2 = await db.signal.count();
    console.log(`B-16c run1: candidates=${r1.nIn} inserted=${r1.inserted} qual=${r1.qual} quant=${r1.quant} dropped_qual=${r1.droppedQual} | SQL signal rows ${n1}`);
    console.log(`B-16c run2: candidates=${r2.nIn} inserted=${r2.inserted} | SQL signal rows ${n2} (duplicates inserted: ${n2 - n1})`);

    expect([r1.nIn, r1.inserted, r1.qual, r1.quant, r1.droppedQual]).toEqual([1, 1, 1, 0, 1]);
    expect([r2.inserted, n1, n2]).toEqual([0, 1, 1]);
    const [s] = await db.signal.findMany();
    expect(s).toMatchObject({ ruleId: 'demand_inflection', kind: 'qual', severity: 3, evidence: { doc_id: d1.id, page: 2 } });
    expect(await db.signal.count({ where: { kind: 'quant' } })).toBe(0);

    // XBRL that does cross the threshold fires exactly once, also on a re-run.
    await db.metric.updateMany({ where: { periodEnd: new Date('2026-09-30T00:00:00Z'), method: 'xbrl' }, data: { value: 1500e7 } });
    const r3 = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    const r4 = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    console.log(`B-16c run3 (XBRL +50 %): inserted=${r3.inserted}; run4: inserted=${r4.inserted} | SQL quant rows ${await db.signal.count({ where: { kind: 'quant' } })}`);
    expect([r3.quant, r3.inserted, r4.inserted]).toEqual([1, 1, 0]);
    expect(await db.signal.findFirst({ where: { kind: 'quant' } })).toMatchObject({ ruleId: 'pat_surprise', evidence: { doc_id: d1.id } });

    // D101: v3 types the same passage as guidance: the v2 row is retired, the new row keeps the document's first detection.
    await analysis(3, [{ ...qual('We expect demand to recover gradually in rural markets, supported by good monsoon.'), type: 'guidance_up' }]);
    const r5 = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    const rows = await db.signal.findMany({ where: { kind: 'qual' }, orderBy: { id: 'asc' } });
    console.log(`D101 run5 (v3): inserted=${r5.inserted} retired=${r5.retired} | qual rows ${rows.map((x) => `${x.ruleId}:${x.retiredAt ? 'retired' : 'live'}`).join(', ')}`);
    expect([r5.inserted, r5.retired]).toEqual([1, 1]);
    expect(rows.map((x) => [x.ruleId, x.retiredAt !== null])).toEqual([['demand_inflection', true], ['guidance_up', false]]);
    expect(rows[1]!.detectedAt).toEqual(rows[0]!.detectedAt);
    expect((await repo.listQual()).map((x) => x.ruleId)).toEqual(['guidance_up']); // D91 merges only live rows

    // D101 rollback: with results_summary back at v2 in the registry, v3 is not read; the v2 row comes back, the v3 row is retired.
    const r6 = await runSignals({ repo: new PrismaSignalsRepo(db, blobs, new Map([['results_summary', 2]])), config: loadSignalsConfig(), log: () => {} });
    const back = await db.signal.findMany({ where: { kind: 'qual' }, orderBy: { id: 'asc' } });
    expect([r6.inserted, r6.retired, r6.unretired]).toEqual([0, 1, 1]);
    expect(back.map((x) => [x.ruleId, x.retiredAt !== null])).toEqual([['demand_inflection', false], ['guidance_up', true]]);
  });

  it('D72: a document whose page 1 names another company gets document.error and no qual signal', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE414G01012', name: 'Muthoot Finance Limited', nseSymbol: 'MUTHOOTFIN', bseCode: '533398' } });
    const pages = ['Shriram Finance Limited\nScrip Code: 511218\nNSE Symbol: SHRIRAMFIN', PAGES[1]!];
    const json = Buffer.from(JSON.stringify(pages));
    const { path: textRef } = await blobs.put(createHash('sha256').update(json).digest('hex'), json);
    const sha = 'b'.repeat(64);
    const d = await db.document.create({ data: { stockId: stock.id, source: 'nse', sourceId: 'm1', docType: 'RESULTS', url: 'https://example.test/Mathew_1.pdf', filedAt: new Date('2026-10-23T09:07:24Z'), sha256: sha, status: 'analysed', extraction: { create: { textRef } } } });
    await db.analysis.create({ data: { documentId: d.id, docSha256: sha, promptId: 'results_summary', promptVersion: 2, model: 'claude-sonnet-5-5', output: { qual_signals: [qual('We expect demand to recover gradually in rural markets, supported by good monsoon.')] }, tokensIn: 1, tokensOut: 1, costInr: 0 } });
    const before = await db.signal.count({ where: { stockId: stock.id } });
    const r = await runSignals({ repo: new PrismaSignalsRepo(db, blobs), config: loadSignalsConfig(), log: () => {} });
    const after = await db.document.findUniqueOrThrow({ where: { id: d.id } });
    console.log(`D72: flagged=${r.flaggedDocs} qual signals for the stock ${before} -> ${await db.signal.count({ where: { stockId: stock.id } })}; error="${after.error}"`);
    expect(r.flaggedDocs).toBe(1);
    expect(await db.signal.count({ where: { stockId: stock.id } })).toBe(0);
    expect(after).toMatchObject({ status: 'analysed', error: 'stock_mismatch: page 1 has BSE 511218 (stock 533398); NSE SHRIRAMFIN (stock MUTHOOTFIN)' });
  });
});

describe('D121 syncSoft on Postgres', () => {
  it('caps a stored row, merges the soft fields into its payload, and restores it when soft is null', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE00D121001', name: 'Soft Label Bank Limited', nseSymbol: 'SOFTBANK' } });
    const row = await db.signal.create({ data: { dedupeKey: `${stock.id}:qual:sha:guidance_up:x`, stockId: stock.id, ruleId: 'guidance_up', kind: 'qual', severity: 4, score: 4, payload: { text: 'positive: s', analysis_id: 7 }, evidence: {} } });
    const repo = new PrismaSignalsRepo(db, blobs);
    const soft = { soft_label: 'Outlook', soft_reason: 'S-G: guidance_up quote has no raise wording', model_severity: 4 };
    expect(await repo.syncSoft([{ dedupeKey: row.dedupeKey!, severity: 2, score: 2, soft }])).toBe(1);
    const capped = await db.signal.findUniqueOrThrow({ where: { id: row.id } });
    expect([capped.severity, capped.score, capped.payload]).toEqual([2, 2, { text: 'positive: s', analysis_id: 7, ...soft }]);
    expect(await repo.syncSoft([{ dedupeKey: row.dedupeKey!, severity: 2, score: 2, soft }])).toBe(0);
    expect(await repo.syncSoft([{ dedupeKey: row.dedupeKey!, severity: 4, score: 4, soft: null }])).toBe(1);
    const back = await db.signal.findUniqueOrThrow({ where: { id: row.id } });
    expect([back.severity, back.score, back.payload]).toEqual([4, 4, { text: 'positive: s', analysis_id: 7 }]);
    console.log('D121 syncSoft: capped 1, unchanged 0, restored 1');
  });
});
