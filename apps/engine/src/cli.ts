import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createDb } from '@ce/db';
import { runBackfill } from './backfill.ts';
import { PrismaAnalysisRepo } from './analyse/prisma-repo.ts';
import { LocalBlobStore } from './blob/local.ts';
import { budgetFor, loadDigestSettings, loadLlmSettings } from './config/settings.ts';
import { buildDigest } from './digest/build.ts';
import { renderEmailHtml, widthProblems } from './digest/email.ts';
import { loadDigestData } from './digest/prisma-repo.ts';
import { PdfExtractor } from './extract/pdf.ts';
import { g0LogRow, runG0 } from './gates/g0.ts';
import { AnthropicLLMClient } from './llm/anthropic.ts';
import { loadPromptRegistry } from './llm/prompt.ts';
import { istDate, PrismaSpendRepo } from './llm/spend.ts';
import { ingestXbrl } from './metrics/ingest.ts';
import { PrismaMetricRepo } from './metrics/prisma-repo.ts';
import { ingestPrices } from './prices/ingest.ts';
import { PrismaPriceRepo } from './prices/prisma-repo.ts';
import { BseSource } from './sources/bse.ts';
import { runAnalyse } from './stages/analyse.ts';
import { runDiscover } from './stages/discover.ts';
import { runExtract } from './stages/extract.ts';
import { runFetch } from './stages/fetch.ts';
import { PrismaAnalyseStageRepo } from './stages/prisma-analyse-repo.ts';
import { PrismaDiscoverRepo } from './stages/prisma-discover-repo.ts';
import { PrismaExtractRepo } from './stages/prisma-extract-repo.ts';
import { PrismaFetchRepo } from './stages/prisma-fetch-repo.ts';
import { PrismaSignalsRepo } from './stages/prisma-signals-repo.ts';
import { runSignals } from './stages/signals.ts';
import { runDoctor } from './stages/doctor.ts';
import { PrismaDoctorRepo } from './stages/prisma-doctor-repo.ts';
import { loadSignalsConfig } from './signals/pat-surprise.ts';
import { parseWatchlistCsv } from './watchlist/csv.ts';
import { stopMessage } from './stop.ts';
import { PrismaStockRepo } from './watchlist/prisma-repo.ts';
import { runValuation } from './valuation/valuation.ts';
import { parseResultsXbrl } from './xbrl/parse.ts';
import { PrismaTenantRepo } from './tenants/prisma-repo.ts';
import { buildTenantDigests, coreWatchlist, loadTenants, resolveTenants } from './tenants/tenants.ts';
import { resolveFromBse } from './watchlist/resolve.ts';
import { Watchlist, WatchlistError } from './watchlist/watchlist.ts';

const USAGE = `usage:
  ce watchlist list
  ce watchlist load [config/watchlist.csv]
  ce watchlist add --nse <SYMBOL> --bse <CODE> [--isin <ISIN>] [--name <NAME>]   (ISIN/name looked up on BSE)
  ce watchlist rm <SYMBOL|CODE|ISIN>
  ce run discover --since <YYYY-MM-DD>                (IST date)
  ce run fetch [--first <N>]                          (non-OTHER docs; --first: only the first N by id)
  ce run extract                                      (fetched docs → text pages + needs_ocr; each sha256 parsed once)
  ce run analyse [--backfill]                         (every prompts/**/*.yaml on the extracted docs it applies to; LLM calls;
                                                       RESULTS > TRANSCRIPT > AR > other until the cap; --backfill: budget_inr_backfill)
  ce run signals                                      (analyses → quote-checked qual signals; XBRL → quant; a re-run adds no duplicate)
  ce run xbrl <file.xml>...                          (results XBRL → metric; stock matched by scrip code)
  ce run prices [--date <YYYY-MM-DD>]                 (BSE bhavcopy of that IST day or the last trading day before)
  ce run valuation --date <YYYY-MM-DD>                (pe_ttm + market_cap from price_daily and metric)
  ce digest [--date <YYYY-MM-DD>] [--out <file.html>]  (DigestJSON → HTML file, no send; default today IST, data/digests/<date>.html;
                                                       after \`ce tenants sync\`: one per tenant, data/digests/<tenant>/<date>.html)
  ce tenants sync                                     (B-26: config/tenants.yaml → tenant tables; watchlist ISINs with no stock row listed)
  ce backfill --quarters <N>                          (discover from today − (N × 92 + 30) days → fetch → extract → analyse --backfill
                                                       → signals → digest; stops at the first stage that is not ok)
  ce g0 --run <N>                                     (appends to handoffs/G0-runs.md)
  ce doctor                                           (B-18: invariants I1–I7 PASS/FAIL, keys set or not, today's spend; exit 1 on a FAIL;
                                                       no exchange or LLM request)`;

const G0_LOG = 'handoffs/G0-runs.md';
const G0_HEADER = `# G0 source gate runs (05-plan: >= 95 % of 20 seed stocks list >= 1 RESULTS filing in the last 120 days; 3 runs on 2 different days)

| run | at | stocks with RESULTS | % | misses |
|---|---|---|---|---|
`;

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      nse: { type: 'string' }, bse: { type: 'string' }, isin: { type: 'string' }, name: { type: 'string' },
      since: { type: 'string' }, run: { type: 'string' }, first: { type: 'string' }, date: { type: 'string' }, backfill: { type: 'boolean' }, out: { type: 'string' }, quarters: { type: 'string' },
    },
  });
  const [group, cmd, arg] = positionals;
  if (!['watchlist', 'run', 'g0', 'digest', 'backfill', 'doctor', 'tenants'].includes(group ?? '') || (!['g0', 'digest', 'backfill', 'doctor'].includes(group!) && !cmd)) {
    console.error(USAGE);
    return 2;
  }

  const db = createDb();
  const wl = new Watchlist(new PrismaStockRepo(db));
  try {
    const blobs = new LocalBlobStore(process.env.BLOB_DIR || 'data/blobs');
    // One function per stage, shared by `ce run <stage>`, `ce digest` and `ce backfill`; each returns ok.
    const stage = {
      discover: async (since: Date) => {
        const r = await runDiscover({ source: new BseSource(), stocks: await wl.list(), repo: new PrismaDiscoverRepo(db), since });
        console.error(`discover: job_run ${r.jobRunId} ok=${r.ok} listed=${r.nIn} inserted=${r.nOut} reclassified=${r.reclassified}${r.error ? ` error=${r.error}` : ''}`);
        return r.ok;
      },
      fetch: async (first?: number) => {
        const r = await runFetch({ repo: new PrismaFetchRepo(db), sources: { bse: new BseSource() }, blobs, first });
        console.error(
          `fetch: job_run ${r.jobRunId} ok=${r.ok} to_fetch=${r.nIn} fetched=${r.nOut} failed=${r.failed} ` +
            `bytes_downloaded=${r.bytesDownloaded} bytes_written=${r.bytesWritten}${r.error ? ` error=${r.error}` : ''}`,
        );
        return r.ok;
      },
      extract: async () => {
        const r = await runExtract({ repo: new PrismaExtractRepo(db), extractor: new PdfExtractor(blobs), blobs });
        console.error(`extract: job_run ${r.jobRunId} ok=${r.ok} to_extract=${r.nIn} extracted=${r.nOut} failed=${r.failed} needs_ocr=${r.needsOcr}`);
        return r.ok;
      },
      analyse: async (backfill: boolean) => {
        // Read on every run: a new or bumped YAML needs no code change (B-10); an invalid one is skipped and listed (D38).
        const { prompts, skipped } = loadPromptRegistry();
        const settings = loadLlmSettings();
        const cap = budgetFor(settings, backfill); // B-14: both caps live in config/settings.yaml
        const llm = new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: cap }, spend: new PrismaSpendRepo(db) });
        const r = await runAnalyse({ prompts, skippedPrompts: skipped, llm, repo: new PrismaAnalyseStageRepo(db, blobs), analyses: new PrismaAnalysisRepo(db) });
        console.error(`analyse: job_run ${r.jobRunId} ok=${r.ok} docs=${r.nIn} analysed=${r.nOut} llm_calls=${r.llmCalls}${r.error ? ` error=${r.error}` : ''}`);
        for (const [p, c] of Object.entries(r.byPrompt)) console.error(`  ${p}: new=${c.new} cached=${c.cached} failed=${c.failed}`);
        console.error(`  prompt files skipped: ${r.skippedPrompts.length}`);
        console.error(`  cap ₹${cap}${backfill ? ' (backfill)' : ''}; backlog (deferred, budget): ${r.backlog}`);
        for (const x of r.skippedPrompts) console.error(`    WARNING: ${x}`);
        return r.ok;
      },
      signals: async () => {
        const r = await runSignals({ repo: new PrismaSignalsRepo(db, blobs), config: loadSignalsConfig() });
        console.error(`signals: job_run ${r.jobRunId} ok=${r.ok} candidates=${r.nIn} inserted=${r.inserted} qual=${r.qual} quant=${r.quant} qual_dropped=${r.droppedQual}${r.error ? ` error=${r.error}` : ''}`);
        return r.ok;
      },
      digest: async (date?: string, outFile?: string) => {
        // B-16: one DigestJSON (D16) → react-email HTML; written to a file, never sent here (B-17 sends)
        const forDate = date ?? istDate(new Date());
        const now = date ? new Date(`${forDate}T07:30:00+05:30`) : new Date();
        const ds = loadDigestSettings();
        const { signals, footer } = await loadDigestData(db, { forDate, now, capInr: loadLlmSettings().budget_inr_daily, skippedPrompts: loadPromptRegistry().skipped, staleDays: ds.staleDays });
        // B-26: one digest per synced tenant (only its stocks); none synced → the single digest as before
        const tenantRepo = new PrismaTenantRepo(db);
        const tenants = await tenantRepo.load();
        const digests = tenants.length
          ? buildTenantDigests({ tenants, stocks: await tenantRepo.stocks(), forDate, now, signals, footer, ...ds }).map((d) => ({ ...d, out: `data/digests/${d.tenantId}/${forDate}.html` }))
          : [{ tenantId: null, digest: buildDigest({ forDate, now, signals, footer, ...ds }), out: outFile ?? `data/digests/${forDate}.html` }];
        let ok = true;
        for (const { tenantId, digest, out } of digests) {
          const html = await renderEmailHtml(digest);
          mkdirSync(dirname(out), { recursive: true });
          writeFileSync(out, html);
          const width = widthProblems(html);
          console.error(`digest ${forDate}${tenantId ? ` tenant=${tenantId}` : ''}: cards=${digest.cards.length} overflow=${digest.overflow.length} failed=${footer.failed.length} needs_ocr=${footer.needsOcr.length} backlog=${footer.backlog} width_problems=${width.length} -> ${out}`);
          for (const w of width) console.error(`  WARNING width: ${w}`);
          ok &&= width.length === 0;
        }
        return ok;
      },
    };
    const exit = (ok: boolean) => (ok ? 0 : 1);

    if (group === 'run' && cmd === 'discover') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(values.since ?? '')) throw new WatchlistError('--since YYYY-MM-DD is required');
      return exit(await stage.discover(new Date(`${values.since}T00:00:00+05:30`)));
    }
    if (group === 'doctor') {
      const analysedDocTypes = new Set(loadPromptRegistry().prompts.flatMap((p) => p.appliesTo));
      const r = await runDoctor({ repo: new PrismaDoctorRepo(db, blobs), now: new Date(), caps: loadLlmSettings(), analysedDocTypes });
      for (const l of r.lines) console.log(l);
      return r.exitCode;
    }
    if (group === 'tenants' && cmd === 'sync') {
      const repo = new PrismaTenantRepo(db);
      const { tenants, missing } = resolveTenants(loadTenants(), await repo.stocks());
      await repo.sync(tenants);
      for (const t of tenants) console.log(`tenant ${t.id}: ${t.stockIds.length} stocks (${t.watchlist})`);
      for (const m of missing) console.log(`  missing: ${m.tenantId} ${m.isin} (no stock row; run ce watchlist import first)`);
      console.log(`core watchlist: ${coreWatchlist(tenants).size} stocks; missing ${missing.length}`);
      return 0;
    }
    if (group === 'digest') {
      if (values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new WatchlistError('--date must be YYYY-MM-DD');
      return exit(await stage.digest(values.date, values.out));
    }
    if (group === 'backfill') {
      // D41 (6) / D42: discover → fetch → extract → analyse (backfill cap) → signals → digest; stops at the first stage not ok.
      const quarters = Number(values.quarters);
      if (!(Number.isInteger(quarters) && quarters > 0)) throw new WatchlistError('--quarters <N> is required');
      return exit(
        await runBackfill({
          quarters, now: new Date(), discover: stage.discover, fetch: () => stage.fetch(), extract: stage.extract,
          analyse: () => stage.analyse(true), signals: stage.signals, digest: () => stage.digest(),
        }),
      );
    }
    if (group === 'g0') {
      const run = Number(values.run);
      if (!Number.isInteger(run) || run < 1) throw new WatchlistError('--run <N> is required');
      const r = await runG0(new BseSource(), await wl.list());
      const row = g0LogRow(run, r);
      if (!existsSync(G0_LOG)) writeFileSync(G0_LOG, G0_HEADER);
      appendFileSync(G0_LOG, `${row}\n`);
      console.log(row);
      return 0;
    }
    if (group === 'run' && cmd === 'fetch') {
      const first = values.first === undefined ? undefined : Number(values.first);
      if (first !== undefined && !(Number.isInteger(first) && first > 0)) throw new WatchlistError('--first must be a positive integer');
      return exit(await stage.fetch(first));
    }
    if (group === 'run' && cmd === 'extract') return exit(await stage.extract());
    if (group === 'run' && cmd === 'analyse') return exit(await stage.analyse(values.backfill === true));
    if (group === 'run' && cmd === 'signals') return exit(await stage.signals());
    if (group === 'run' && cmd === 'xbrl') {
      const files = positionals.slice(2);
      if (files.length === 0) throw new WatchlistError('ce run xbrl <file.xml>...');
      const repo = new PrismaMetricRepo(db);
      for (const file of files) {
        const xml = readFileSync(file, 'utf8');
        const parsed = parseResultsXbrl(xml);
        const code = parsed.kind === 'results' ? (parsed.scripCode ?? '') : '';
        const stock = code ? await db.stock.findUnique({ where: { bseCode: code } }) : null;
        if (!stock) throw new WatchlistError(`${file}: no watchlist stock with BSE code "${code}"`);
        const r = await ingestXbrl({ repo, stockId: stock.id, sourceDocId: null, xmls: [xml] });
        console.error(`xbrl: ${stock.nseSymbol} ${file}: ${r.kind === 'written' ? `${r.rows} rows, ${r.basis}, period_end ${r.periodEnd}` : `skipped, ${r.reason}`}`);
      }
      return 0;
    }
    if (group === 'run' && (cmd === 'prices' || cmd === 'valuation')) {
      if (values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new WatchlistError('--date must be YYYY-MM-DD');
      const stocks = await wl.list();
      if (cmd === 'prices') {
        const asOf = values.date ? new Date(`${values.date}T12:00:00+05:30`) : new Date();
        const r = await ingestPrices({ source: new BseSource(), stocks, repo: new PrismaPriceRepo(db), asOf });
        console.error(`prices: bhavcopy ${r.date} matched=${r.matched} inserted=${r.inserted} missing=${r.missing.join(',') || 'none'}`);
        return 0;
      }
      if (!values.date) throw new WatchlistError('--date YYYY-MM-DD is required');
      const date = new Date(`${values.date}T00:00:00Z`);
      const r = await runValuation({ metrics: new PrismaMetricRepo(db), prices: new PrismaPriceRepo(db), stockIds: stocks.map((x) => x.id), date });
      console.error(`valuation: ${values.date} pe_ttm written=${r.written} skipped=${r.skipped.length}`);
      for (const x of r.skipped) console.error(`  stock ${x.stockId}: ${x.reason}`);
      return 0;
    }
    if (group === 'run') {
      console.error(USAGE);
      return 2;
    }
    switch (cmd) {
      case 'list':
        for (const s of await wl.list()) console.log([s.nseSymbol, s.bseCode, s.isin, s.name].join('\t'));
        return 0;
      case 'load': {
        const { added, unchanged } = await wl.load(parseWatchlistCsv(readFileSync(arg ?? 'config/watchlist.csv', 'utf8')));
        console.error(`watchlist: ${added} added, ${unchanged} unchanged`);
        return 0;
      }
      case 'add': {
        const { day, master } = await new BseSource().fetchMaster();
        const ids = resolveFromBse({ nseSymbol: values.nse ?? '', bseCode: values.bse ?? '', isin: values.isin, name: values.name }, master);
        console.error(`BSE bhavcopy ${day}: ${ids.bseCode} = ${ids.isin} (${ids.name})`);
        const s = await wl.add(ids);
        console.error(`added ${s.nseSymbol} (${s.isin})`);
        return 0;
      }
      case 'rm': {
        if (!arg) break;
        const s = await wl.rm(arg);
        console.error(`removed ${s.nseSymbol} (${s.isin})`);
        return 0;
      }
    }
    console.error(USAGE);
    return 2;
  } catch (err) {
    const stop = stopMessage(err); // billing/auth/budget: one line, no retry
    if (stop) {
      console.error(stop);
      return 1;
    }
    if (err instanceof WatchlistError || (err instanceof Error && err.message.startsWith('watchlist CSV'))) {
      console.error(`error: ${err.message}`);
      return 1;
    }
    throw err;
  } finally {
    await db.$disconnect();
  }
}

process.exitCode = await main(process.argv.slice(2));
