import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runClientAnalyse } from '../src/analyse/client.ts';
import { PrismaClientDocRepo } from '../src/analyse/prisma-client.ts';
import { PrismaAnalysisRepo } from '../src/analyse/prisma-repo.ts';
import { LocalBlobStore } from '../src/blob/local.ts';
import { parseClientPrompt } from '../src/llm/client-prompt.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt } from '../src/llm/prompt.ts';
import { PrismaAnalyseStageRepo } from '../src/stages/prisma-analyse-repo.ts';
import { PrismaSignalsRepo } from '../src/stages/prisma-signals-repo.ts';

// `pnpm test:db` only (B-27): client rows are stored with layer client and the tenant's scope; the signals stage (core
// only) never reads them; the digest's client sections come back checked, for the tenant that owns them only.
let db: PrismaClient;
let blobs: LocalBlobStore;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  blobs = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'ce-blobs-')));
  await db.$executeRawUnsafe('TRUNCATE stock, document, extraction, analysis, metric, signal, job_run RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

const CORES = [loadPrompt('results_summary'), loadPrompt('transcript_analysis')];
const CLIENT = parseClientPrompt(
  `id: acme_checklist\nlayer: client\nextends: results_summary\nversion: 1\nquestions:\n  - { id: growth, text: "Growth outlook?", figures: [nii] }\noutput_sections: [checklist_answers]\nsystem: s\nuser: "{{questions}} {{doc.text}}"\n`,
  CORES,
);
const PAGES = ['Management expects loan growth of 18 to 20 per cent in FY27, led by retail and SME.'];

describe('client layer on Postgres (B-27)', () => {
  it('stores client rows as layer client / scope tenant; signals ignore them; sections are per tenant', async () => {
    const stock = await db.stock.create({ data: { isin: 'INE000B2701', name: 'Bank', nseSymbol: 'BANK', bseCode: '500027' } });
    const json = Buffer.from(JSON.stringify(PAGES));
    const sha = createHash('sha256').update('doc').digest('hex');
    const { path: textRef } = await blobs.put(createHash('sha256').update(json).digest('hex'), json);
    await db.document.create({ data: { stockId: stock.id, source: 'bse', sourceId: 'r1', docType: 'RESULTS', url: 'https://example.test/r1.pdf', filedAt: new Date('2026-10-24T10:00:00Z'), sha256: sha, status: 'analysed', extraction: { create: { textRef } } } });
    await db.metric.create({ data: { stockId: stock.id, periodEnd: new Date('2026-09-30'), metricName: 'nii', value: 5e10, unit: 'INR', method: 'computed' } }); // NII is computed (interest earned − expended), still D5-safe

    const llm = new FakeLLMClient(() => ({ checklist_answers: [{ question_id: 'growth', addressed: true, answer: 'Loans to grow 18-20%.', page: 1, quote: PAGES[0] }] }));
    const r = await runClientAnalyse({ tenants: [{ id: 'acme', stockIds: [stock.id], clients: [CLIENT] }, { id: 'other', stockIds: [stock.id], clients: [] }], cores: CORES, llm, repo: new PrismaAnalyseStageRepo(db, blobs), analyses: new PrismaAnalysisRepo(db), log: () => {} });
    expect(r.byTenant.acme).toEqual({ new: 1, cached: 0, failed: 0 });
    expect(await db.analysis.findMany({ select: { promptId: true, scope: true, layer: true } })).toEqual([{ promptId: 'acme_checklist', scope: 'acme', layer: 'client' }]);
    expect(await new PrismaSignalsRepo(db, blobs).listAnalyses()).toEqual([]); // core only

    const sections = await new PrismaClientDocRepo(db, blobs).sections([{ id: 'acme', stockIds: [stock.id], clients: [CLIENT] }, { id: 'other', stockIds: [stock.id], clients: [] }], new Date('2026-10-20T00:00:00Z'));
    const s = sections.get('acme')!.get('BANK')![0]!;
    expect([s.counts, s.answers[0]!.page, s.figures.map((f) => f.latest)]).toEqual([{ answered: 1, notAddressed: 0, quoteFailed: 0 }, 1, ['₹5,000.00 cr']]);
    expect(sections.has('other')).toBe(false);
  });
});
