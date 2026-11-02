import { createDb, type PrismaClient } from '@ce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDigestSettings } from '../src/config/settings.ts';
import { buildDigest } from '../src/digest/build.ts';
import { renderEmailHtml, widthProblems } from '../src/digest/email.ts';
import { loadDigestData } from '../src/digest/prisma-repo.ts';
import { digestRow, recordDigest } from '../src/digest/record.ts';
import { PrismaDigestSendRepo } from '../src/digest/send-once.ts';

// `pnpm test:db` only (B-16): the digest footer is checked against SQL counts on a seeded ce_test.
let db: PrismaClient;
const NOW = new Date('2026-10-24T01:30:00Z'); // 07:00 IST
const PDF = (id: string) => `https://www.bseindia.com/xml-data/corpfiling/AttachHis/${id}.pdf`;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.pathname !== '/ce_test') throw new Error(`db tests truncate tables; refusing to run on ${url.pathname.slice(1) || '(none)'}, only ce_test`);
  db = createDb();
  await db.$executeRawUnsafe('TRUNCATE stock, document, extraction, metric, job_run, signal, digest, analysis, llm_spend_daily RESTART IDENTITY CASCADE');
});
afterAll(async () => {
  await db?.$disconnect();
});

describe('digest from Postgres (B-16 done_when, offline part)', () => {
  it('≤ 20 cards; footer failed and needs_ocr counts equal the SQL counts; 600 px width check passes', async () => {
    // 24 stocks, each with a severity-5 signal today and 2 documents; statuses spread so every footer list has rows
    const statuses = ['failed', 'extracted', 'analysed', 'fetched'] as const;
    for (let i = 0; i < 24; i++) {
      const sym = `STK${String(i).padStart(2, '0')}`;
      const stock = await db.stock.create({ data: { isin: `INE${String(i).padStart(9, '0')}`, name: `${sym} Limited`, nseSymbol: sym, bseCode: String(500000 + i) } });
      for (let j = 0; j < 2; j++) {
        const status = statuses[(i + j) % 4]!;
        const needsOcr = status === 'extracted' && i % 3 === 0;
        await db.document.create({
          data: {
            stockId: stock.id, source: 'bse', sourceId: `${i}-${j}`, docType: j ? 'ANNUAL_REPORT' : 'RESULTS', url: PDF(`${i}-${j}`), filedAt: new Date('2026-10-20T10:00:00Z'),
            sha256: `${i}-${j}`.padEnd(64, '0'), status, error: status === 'failed' ? `schema invalid ${i}-${j}` : null,
            extraction: status === 'extracted' || status === 'analysed' ? { create: { textRef: 'x', needsOcr } } : undefined,
          },
        });
      }
      if (i < 20) await db.metric.create({ data: { stockId: stock.id, periodEnd: new Date('2026-09-30'), metricName: 'revenue', value: 1, unit: 'INR', method: 'xbrl' } });
      await db.signal.create({
        data: { stockId: stock.id, ruleId: 'guidance_up', kind: 'qual', severity: 5, score: 5, detectedAt: new Date(NOW.getTime() - i * 3_600_000),
          payload: { text: `positive: ${sym} raised guidance` }, evidence: { doc_id: null, url: PDF(`${i}-0`), page: 2, quote: 'We now expect double digit growth for the full year', model_quote: 'MODEL WORDS' } },
      });
    }
    await db.llmSpendDaily.create({ data: { date: new Date('2026-10-24T00:00:00Z'), costInr: 46.52 } });

    const settings = loadDigestSettings();
    const { signals, footer } = await loadDigestData(db, { forDate: '2026-10-24', now: NOW, capInr: 200, skippedPrompts: [], staleDays: settings.staleDays, analysedDocTypes: ['RESULTS', 'TRANSCRIPT', 'INVESTOR_PPT'] });
    const digest = buildDigest({ forDate: '2026-10-24', now: NOW, signals, footer, ...settings });
    const html = await renderEmailHtml(digest);

    const [counts] = await db.$queryRawUnsafe<{ failed: bigint; ocr: bigint }[]>(
      `SELECT (SELECT count(*) FROM document WHERE status = 'failed') AS failed,
              (SELECT count(*) FROM document d JOIN extraction e ON e.document_id = d.id WHERE e.needs_ocr) AS ocr`,
    );
    const { failed, ocr } = counts!;
    const cards = html.match(/data-card="/g)?.length ?? 0;
    const failedRows = html.match(/data-failed="/g)?.length ?? 0;
    const ocrRows = html.match(/data-ocr="/g)?.length ?? 0;
    const width = widthProblems(html);
    console.log(`B-16: cards=${cards} (≤ 20; stocks with signals 24) overflow=${digest.overflow.length} failed footer=${failedRows} SQL=${failed} needs_ocr footer=${ocrRows} SQL=${ocr} stale=${footer.staleStocks.length} backlog=${footer.backlog} width problems=${width.length} html bytes=${Buffer.byteLength(html)}`);
    expect(cards).toBeLessThanOrEqual(20);
    expect(cards).toBe(settings.maxCards); // the cap is reached (24 stocks with signals); D102 cap 10
    expect(failedRows).toBe(Number(failed));
    expect(Number(failed)).toBeGreaterThan(0);
    expect(html).toMatch(new RegExp(`Failed: ${failed}\\b`));
    expect(ocrRows).toBe(Number(ocr));
    expect(Number(ocr)).toBeGreaterThan(0);
    expect(width).toEqual([]);
    expect(html).not.toContain('MODEL WORDS'); // D38
    expect(footer.staleStocks.map((s) => s.symbol)).toEqual(['STK20', 'STK21', 'STK22', 'STK23']);
    expect(html).toMatch(/₹46\.52 \(scenario_writer ₹0\.00\) of ₹200\.00/); // D122 (4): the scenario_writer part is shown (none that day)
  });
});

describe('D109: the digest row keeps the counts', () => {
  it('n_cards and footer counts are written, the send claim keeps them, a rerun overwrites them', async () => {
    const settings = loadDigestSettings();
    const { signals, footer } = await loadDigestData(db, { forDate: '2026-10-24', now: NOW, capInr: 200, skippedPrompts: [], staleDays: settings.staleDays, analysedDocTypes: ['RESULTS', 'TRANSCRIPT', 'INVESTOR_PPT'] });
    const digest = buildDigest({ forDate: '2026-10-24', now: NOW, signals, footer, ...settings });
    await recordDigest(db, '2026-10-24', digestRow([{ tenantId: null, digest }], footer));
    expect(await new PrismaDigestSendRepo(db).claim('2026-10-24', new Date())).toBe(true);
    const row = await db.digest.findUniqueOrThrow({ where: { forDate: new Date('2026-10-24T00:00:00Z') } });
    console.log(`D109: n_cards=${row.nCards} footer=${JSON.stringify(row.footer)}`);
    expect(row.nCards).toBe(digest.cards.length);
    expect(row.sentEmailAt).not.toBeNull();
    expect(row.footer).toMatchObject({ tenants: { '-': { cards: digest.cards.length, overflow: digest.overflow.length } }, failed: footer.failed.length, needsOcr: footer.needsOcr.length });
    await recordDigest(db, '2026-10-24', digestRow([{ tenantId: null, digest: { ...digest, cards: [] } }], footer));
    expect((await db.digest.findUniqueOrThrow({ where: { forDate: new Date('2026-10-24T00:00:00Z') } })).nCards).toBe(0);
  });
});
