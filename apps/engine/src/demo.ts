// B-09 walking skeleton: `pnpm demo --stock <NSE symbol>`.
// One stock end to end: 5 quarters of results XBRL → discover + fetch + extract the latest results PDF → results_summary
// (cached by doc_sha256) → pat_surprise + quote-checked qual signals → plain HTML email to SMTP_USER.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDb } from '@ce/db';
import { analyseDocument, type AnalyseOutcome } from './analyse/analyse.ts';
import { PrismaAnalysisRepo } from './analyse/prisma-repo.ts';
import { LocalBlobStore } from './blob/local.ts';
import { loadLlmSettings } from './config/settings.ts';
import { buildDigest, type SignalRow } from './digest/build.ts';
import { renderEmailHtml, sendEmail, smtpFromEnv } from './digest/email.ts';
import { PdfExtractor } from './extract/pdf.ts';
import { AnthropicLLMClient } from './llm/anthropic.ts';
import { loadPrompt } from './llm/prompt.ts';
import { istDate, PrismaSpendRepo } from './llm/spend.ts';
import { ingestXbrl } from './metrics/ingest.ts';
import { PrismaMetricRepo } from './metrics/prisma-repo.ts';
import { loadSignalsConfig, PatSurpriseRule } from './signals/pat-surprise.ts';
import { verifyQuotes } from './signals/qual.ts';
import { BseSource } from './sources/bse.ts';
import { runDiscover } from './stages/discover.ts';
import { runExtract } from './stages/extract.ts';
import { runFetch } from './stages/fetch.ts';
import { stopMessage, trapBlocks } from './stop.ts';
import { PrismaDiscoverRepo } from './stages/prisma-discover-repo.ts';
import { PrismaExtractRepo } from './stages/prisma-extract-repo.ts';
import { PrismaFetchRepo } from './stages/prisma-fetch-repo.ts';
import { parseWatchlistCsv } from './watchlist/csv.ts';
import { PrismaStockRepo } from './watchlist/prisma-repo.ts';
import { Watchlist } from './watchlist/watchlist.ts';

const QUARTERS = 5; // latest + the same quarter a year earlier, for YoY
const DAY = 86_400_000;
const log = (msg: string) => console.error(`demo: ${msg}`);

async function main(argv: string[]): Promise<number> {
  const t0 = Date.now();
  const { values } = parseArgs({ args: argv, options: { stock: { type: 'string' } } });
  if (!values.stock) {
    console.error('usage: pnpm demo --stock <NSE symbol>');
    return 2;
  }
  const db = createDb(); // loads .env (DATABASE_URL, ANTHROPIC_API_KEY, SMTP_*); values are never printed
  try {
    const settings = loadLlmSettings();
    const smtp = smtpFromEnv();
    const trap = trapBlocks(new BseSource()); // a host still blocked after its cool-downs stops the run (fix c)
    const bse = trap.source;
    const blobs = new LocalBlobStore(process.env.BLOB_DIR || 'data/blobs');

    // 1. Watchlist (a fresh database has none yet).
    const wl = new Watchlist(new PrismaStockRepo(db));
    const loaded = await wl.load(parseWatchlistCsv(readFileSync('config/watchlist.csv', 'utf8')));
    const stock = (await wl.list()).find((s) => s.nseSymbol === values.stock!.toUpperCase());
    if (!stock) throw new Error(`${values.stock} is not on config/watchlist.csv`);
    log(`watchlist ${loaded.added} added, ${loaded.unchanged} unchanged; seed ${stock.nseSymbol} (BSE ${stock.bseCode})`);

    // 2. Backfill 5 quarters of results XBRL (metrics for pat_surprise come only from here, D5).
    const quarters = (await bse.listResultsXbrl(stock.bseCode)).slice(0, QUARTERS);
    const metricRepo = new PrismaMetricRepo(db);
    for (const q of quarters) {
      const r = await ingestXbrl({ repo: metricRepo, stockId: stock.id, sourceDocId: null, xmls: [await bse.downloadXbrl(q)], log });
      log(`xbrl ${q.quarterCode} ${r.kind === 'written' ? `${r.rows} rows, ${r.basis}, period_end ${r.periodEnd}` : `skipped: ${r.reason}`}`);
    }
    const latest = quarters[0];
    if (!latest) throw new Error(`BSE lists no results XBRL for ${stock.bseCode}`);

    // 3. Discover + fetch this stock's RESULTS filings since the latest quarter ended.
    const since = new Date(Date.parse(`${latest.periodEnd}T00:00:00+05:30`) + DAY);
    const disc = await runDiscover({ source: bse, stocks: [stock], repo: new PrismaDiscoverRepo(db), since });
    trap.rethrow();
    log(`discover since ${since.toISOString().slice(0, 10)}: listed ${disc.nIn}, new ${disc.nOut}${disc.error ? `, error ${disc.error}` : ''}`);
    const fetchRepo = new PrismaFetchRepo(db);
    const onlySeedResults = Object.assign(Object.create(fetchRepo) as PrismaFetchRepo, {
      listToFetch: async (o: { first?: number }) => (await fetchRepo.listToFetch(o)).filter((d) => d.stockId === stock.id && d.docType === 'RESULTS' && d.filedAt >= since),
    });
    const fetched = await runFetch({ repo: onlySeedResults, sources: { bse }, blobs });
    trap.rethrow();
    log(`fetch: ${fetched.nOut}/${fetched.nIn} fetched${fetched.error ? `, ${fetched.error}` : ''}`);

    // 4. Extract the seed's fetched results PDFs through the extract stage (B-16b); read each sha256's pages once.
    const seedDocs = { stockId: stock.id, docType: 'RESULTS', filedAt: { gte: since }, sha256: { not: null } } as const;
    const seedIds = new Set((await db.document.findMany({ where: seedDocs, select: { id: true } })).map((d) => d.id));
    const extractRepo = new PrismaExtractRepo(db);
    const onlySeedExtract = Object.assign(Object.create(extractRepo) as PrismaExtractRepo, {
      listToExtract: async () => (await extractRepo.listToExtract()).filter((d) => seedIds.has(d.id)),
    });
    const extracted = await runExtract({ repo: onlySeedExtract, extractor: new PdfExtractor(blobs), blobs, log });
    log(`extract: ${extracted.nOut}/${extracted.nIn} extracted, ${extracted.needsOcr} need OCR${extracted.error ? `, ${extracted.error}` : ''}`);
    const docs = await db.document.findMany({ where: { ...seedDocs, extraction: { isNot: null } }, include: { extraction: true }, orderBy: { filedAt: 'desc' } });
    const bySha = new Map<string, { textByPage: string[]; needsOcr: boolean }>();
    for (const d of docs) {
      if (bySha.has(d.sha256!)) continue;
      const textByPage = JSON.parse(Buffer.from(await blobs.get(d.extraction!.textRef)).toString('utf8')) as string[];
      bySha.set(d.sha256!, { textByPage, needsOcr: d.extraction!.needsOcr });
    }
    const near = (d: (typeof docs)[number]) => Math.abs(d.filedAt.getTime() - latest.filedAt.getTime()) <= 2 * DAY;
    const usable = docs.filter((d) => !bySha.get(d.sha256!)!.needsOcr);
    const chosen = [...usable].sort((a, b) => Number(near(b)) - Number(near(a)) || bySha.get(b.sha256!)!.textByPage.length - bySha.get(a.sha256!)!.textByPage.length)[0];
    const needsOcr = docs.filter((d) => bySha.get(d.sha256!)!.needsOcr).map((d) => d.url);
    log(`extract: ${docs.length} results docs, ${bySha.size} distinct, ${needsOcr.length} need OCR`);

    // 5. Analyse (results_summary v1).
    const spend = new PrismaSpendRepo(db);
    const llm = new AnthropicLLMClient({ settings, spend, log });
    const prompt = loadPrompt('results_summary');
    const metrics = await metricRepo.listMetrics(stock.id, ['revenue_from_operations', 'ebitda', 'pat_owners', 'eps_diluted', 'total_borrowings']);
    const prevEnd = quarters[1]?.periodEnd;
    const prevMetrics = Object.fromEntries(metrics.filter((m) => m.periodEnd.toISOString().slice(0, 10) === prevEnd).map((m) => [m.metricName, m.value]));
    let outcome: AnalyseOutcome | null = null;
    const failed: { url: string; error: string }[] = [];
    if (chosen) {
      log(`analyse: doc ${chosen.id} filed ${chosen.filedAt.toISOString()} (${bySha.get(chosen.sha256!)!.textByPage.length} pages) ${chosen.url}`);
      outcome = await analyseDocument({ llm, prompt, repo: new PrismaAnalysisRepo(db), doc: { id: chosen.id, sha256: chosen.sha256! }, stock, textByPage: bySha.get(chosen.sha256!)!.textByPage, prevMetrics: { period_end: prevEnd, ...prevMetrics }, log });
      const same = { stockId: stock.id, sha256: chosen.sha256 }; // D21: every row with these bytes shares the analysis
      if (outcome.kind === 'failed') {
        await db.document.updateMany({ where: same, data: { status: 'failed', error: outcome.error } });
        failed.push({ url: chosen.url, error: outcome.error });
      } else await db.document.updateMany({ where: same, data: { status: 'analysed', error: null } });
      log(`analyse: ${outcome.kind}, ${outcome.calls} new LLM call(s)`);
    } else log('analyse: no text-layer results PDF since the latest quarter; nothing to analyse');
    for (const d of await db.document.findMany({ where: { stockId: stock.id, status: 'failed', filedAt: { gte: since }, NOT: { sha256: chosen?.sha256 ?? '' } } })) {
      failed.push({ url: d.url, error: d.error ?? 'failed' });
    }

    // 6. Signals: pat_surprise from XBRL + qual signals whose quote is on their page.
    type DemoSignal = Omit<SignalRow, 'stock' | 'quote' | 'detectedAt'> & { quote?: string; modelQuote?: string };
    const signals: DemoSignal[] = [];
    const link = chosen?.url ?? latest.url;
    const pat = new PatSurpriseRule(loadSignalsConfig().pat_surprise).evaluate(stock, metrics);
    if (pat) {
      const p = pat.payload;
      signals.push({ ruleId: pat.ruleId, kind: 'quant', severity: pat.severity, link, page: null, text: `PAT (owners) ${(p.growth * 100).toFixed(1)} % YoY: ₹${(p.current / 1e7).toFixed(0)} cr in the quarter to ${p.periodEnd} vs ₹${(p.previous / 1e7).toFixed(0)} cr to ${p.prevPeriodEnd} (XBRL)` });
    }
    log(`pat_surprise: ${pat ? `fired, ${(pat.payload.growth * 100).toFixed(1)} % YoY` : 'no signal'}`);
    let dropped = 0;
    if (outcome && outcome.kind !== 'failed' && chosen) {
      const v = verifyQuotes(outcome.output.qual_signals ?? [], bySha.get(chosen.sha256!)!.textByPage);
      dropped = v.dropped.length;
      for (const d of v.dropped) log(`qual signal dropped: ${d.signal.type} p.${d.signal.evidence_page}: ${d.reason}`);
      for (const s of v.kept) signals.push({ ruleId: s.type, kind: 'qual', severity: s.severity, link, page: s.evidence_page, text: `${s.direction}: ${s.summary}`, quote: s.evidence_quote, modelQuote: s.model_quote });
    }

    // 7. Digest row + signals, then the email.
    const forDate = istDate(new Date());
    const digest = await db.digest.upsert({ where: { forDate: new Date(`${forDate}T00:00:00Z`) }, create: { forDate: new Date(`${forDate}T00:00:00Z`) }, update: {} });
    await db.signal.deleteMany({ where: { stockId: stock.id, digestId: digest.id } }); // a re-run replaces today's rows
    await db.signal.createMany({
      data: signals.map((s) => ({
        stockId: stock.id, ruleId: s.ruleId, kind: s.kind, severity: s.severity, score: s.severity, digestId: digest.id,
        payload: s.kind === 'quant' ? (pat?.payload ?? {}) : { text: s.text },
        evidence: { doc_id: chosen?.id ?? null, url: s.link, page: s.page, quote: s.quote ?? null, ...(s.modelQuote && { model_quote: s.modelQuote }) }, // D38
      })),
    });
    const newCalls = outcome?.calls ?? 0;
    const spentInr = await spend.spentInr(forDate);
    const footer = {
      discovered: docs.length, analysed: outcome && outcome.kind !== 'failed' ? 1 : 0, failed: failed.map((x) => ({ label: `${stock.nseSymbol} RESULTS`, ...x })),
      needsOcr: needsOcr.map((url) => ({ label: `${stock.nseSymbol} RESULTS`, url })), sourcesUnreachable: [], spendInr: spentInr, capInr: settings.budget_inr_daily,
      staleDays: 100, staleStocks: [], backlog: 0, skippedPrompts: [], droppedSignals: dropped,
    };
    // D16: one DigestJSON → HTML; the demo always shows its one stock as a card (threshold 0)
    const now = new Date();
    const rows = signals.map((s): SignalRow => ({ ...s, stock: { symbol: stock.nseSymbol, name: stock.name }, quote: s.quote ?? null, detectedAt: now }));
    const html = await renderEmailHtml(buildDigest({ forDate, now, signals: rows, footer, maxCards: 1, cardThreshold: 0 }));
    const sent = await sendEmail(smtp, `Coverage digest ${forDate}: ${stock.nseSymbol}, ${signals.length} signal(s)`, html);
    await db.digest.update({ where: { id: digest.id }, data: { sentEmailAt: new Date(), nCards: signals.length ? 1 : 0, footer } });

    const spendRow = await db.llmSpendDaily.findUnique({ where: { date: new Date(`${forDate}T00:00:00Z`) } });
    console.log(`wall time: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    console.log(`signals: ${signals.length} (quant ${signals.filter((s) => s.kind === 'quant').length}, qual ${signals.filter((s) => s.kind === 'qual').length}; qual dropped ${dropped})`);
    for (const s of signals) console.log(`  ${s.ruleId} sev ${s.severity}: ${s.text} -> ${s.page ? `${s.link}#page=${s.page}` : s.link}`);
    console.log(`email sent: message-id ${sent.messageId}`);
    console.log(`llm_spend_daily: date ${forDate} cost_inr ${spendRow ? Number(spendRow.costInr).toFixed(4) : 'none'} (cap ₹${settings.budget_inr_daily})`);
    if (outcome?.kind === 'new') {
      console.log(`results_summary call: model ${outcome.model}, ${outcome.tokensIn} in / ${outcome.tokensOut} out tokens, ₹${outcome.costInr.toFixed(4)} incl. GST (${outcome.calls} call(s))`);
    }
    console.log(`${newCalls} new LLM calls`);
    return 0;
  } catch (err) {
    const stop = stopMessage(err); // billing/auth/budget or a blocked source: one line, no stack trace, no retry
    if (stop) {
      console.error(stop);
      return 1;
    }
    throw err;
  } finally {
    await db.$disconnect();
  }
}

process.exitCode = await main(process.argv.slice(2));
