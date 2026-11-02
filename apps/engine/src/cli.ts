import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { stringify } from 'yaml';
import { createDb } from '@ce/db';
import { applyDbOption } from './db-url.ts';
import { backfillSince, runBackfill } from './backfill.ts';
import { BILLING_STOP, BUDGET_STOP, type PlanDoc, planBackfillLlm } from './backfill-plan.ts';
import { runClientAnalyse } from './analyse/client.ts';
import { renderAnswersMarkdown } from './analyse/client-report.ts';
import { PrismaClientDocRepo } from './analyse/prisma-client.ts';
import { chooseClientDocs, runPromptTest } from './analyse/prompt-test.ts';
import { PrismaAnalysisRepo } from './analyse/prisma-repo.ts';
import { LocalBlobStore } from './blob/local.ts';
import { budgetFor, loadDeliverySettings, loadDigestSettings, loadLlmSettings } from './config/settings.ts';
import { buildDigest, type SignalRow } from './digest/build.ts';
import { renderEmailHtml, sendEmail, type SmtpEnv, smtpFromEnv, widthProblems } from './digest/email.ts';
import { digestSteps, liveSubject, routeEmails, type TenantEmail } from './digest/recipients.ts';
import { composeDigestEmail, systemPdf } from './digest/pdf.ts';
import { ocrAvailable, sweepOcrDeadline, TesseractEngine } from './extract/ocr.ts';
import { runOcr } from './stages/ocr.ts';
import { PrismaOcrRepo } from './stages/prisma-ocr-repo.ts';
import { PrismaDigestSendRepo, sendDigestOnce } from './digest/send-once.ts';
import { loadDigestData, loadSpend } from './digest/prisma-repo.ts';
import { digestOutPaths } from './digest/out-paths.ts';
import { countBacklog } from './analyse/backlog.ts';
import { digestRow, recordDigest } from './digest/record.ts';
import type { DigestJSON } from './digest/digest-json.ts';
import { PrismaScenarioRepo } from './digest/prisma-scenario-repo.ts';
import { loadPreviousDigests, markRepeats } from './digest/repeats.ts';
import { feedbackReportFrom, importFeedback, PrismaFeedbackRepo } from './feedback/store.ts';
import { priceTargetHits, renderScenariosMarkdown, runScenarios, type ScenarioOutput, type ScenarioRunReport, scenarioTargets, withScenarios } from './digest/scenario.ts';
import { draftLabel, type EvalLabel, labelSheet, mergeDraft,loadEvalLabels, pickFilings, runEval } from './eval/eval.ts';
import { PrismaEvalRepo } from './eval/prisma-repo.ts';
import { PdfExtractor } from './extract/pdf.ts';
import { g0LogRow, runG0 } from './gates/g0.ts';
import { AnthropicLLMClient } from './llm/anthropic.ts';
import { AnthropicBatchApi } from './llm/batch.ts';
import { loadClientPrompt, TENANT_PROMPTS_DIR } from './llm/client-prompt.ts';
import { loadPromptRegistry, promptDocInfo } from './llm/prompt.ts';
import { figuresFromInrGst, fmtFigures, istDate, PrismaSpendRepo, RunSpendRepo, type SpendRepo } from './llm/spend.ts';
import { collectBatch, submitBatch } from './stages/analyse-batch.ts';
import { PrismaBatchRepo } from './stages/prisma-batch-repo.ts';
import { ingestXbrl } from './metrics/ingest.ts';
import { PrismaMetricRepo } from './metrics/prisma-repo.ts';
import { runDailyPrices } from './prices/daily.ts';
import { PrismaJobLog } from './stages/prisma-job-log.ts';
import { PrismaPriceRepo } from './prices/prisma-repo.ts';
import { intervalMs, loadSourcesConfig } from './config/sources.ts';
import { BseSource, bseClient, istDay, istDayStart, verifyWithLookback } from './sources/bse.ts';
import { NseRefusedError, type NseRow, NseSource, nseClient, nseSession, parseNseFinancialResults } from './sources/nse.ts';
import { probeOverrides, runNseProbe } from './sources/nse-probe.ts';
import { BlockStop, noCooldown, type PoliteClientOptions, RequestCapError } from './sources/http.ts';
import type { FilingSource } from './sources/types.ts';
import { runAnalyse } from './stages/analyse.ts';
import { AUDIT_TYPES, runAudit, sampleStocks } from './stages/audit.ts';
import { duplicateAnalyses, runDedupe, toAnalyse } from './stages/dedupe.ts';
import { runDiscover, runMarketDiscover, unionCoverage } from './stages/discover.ts';
import { runExtract } from './stages/extract.ts';
import { PrismaDedupeRepo } from './stages/prisma-dedupe-repo.ts';
import { runFetch } from './stages/fetch.ts';
import { fetchQuarterXbrl, runXbrlFetch } from './stages/xbrl-fetch.ts';
import { type HistoryPlan, NSE_ARCHIVES_HOST, runHistoryBackfill, splitPlan, WWW_HOST } from './stages/history-backfill.ts';
import { FileListCache, FileSkipLedger, PrismaHistoryRepo } from './stages/prisma-history-repo.ts';
import { probeXbrl } from './stages/xbrl-probe.ts';
import { PoliteLinkFetcher, runLinkFetch } from './stages/link-fetch.ts';
import { PrismaLinkFetchRepo } from './stages/prisma-link-fetch-repo.ts';
import { PrismaAnalyseStageRepo } from './stages/prisma-analyse-repo.ts';
import { PrismaLockRepo } from './stages/prisma-lock-repo.ts';
import { acquireRunLock, exchangeJob, staleNote } from './stages/run-lock.ts';
import { stopMessage, trapBlocks } from './stop.ts';
import { BSE_OFF, bseStage } from './sources/bse-switch.ts';
import { BseBudget, type BseUse, bseUseAllowed, pauseLine, setBseBudget, softBse } from './sources/bse-budget.ts';
import { PrismaBseRequestStore } from './sources/prisma-bse-request-store.ts';
import { loadShadowDays, renderShadowReport } from './stages/shadow-report.ts';
import cron from 'node-cron';
import { PgBossQueue } from './scheduler/pgboss.ts';
import { type JobStages, SCHEDULE, TIMEZONE, runJob, startScheduler } from './scheduler/schedule.ts';
import { PrismaDiscoverRepo } from './stages/prisma-discover-repo.ts';
import { PrismaExtractRepo } from './stages/prisma-extract-repo.ts';
import { PrismaFetchRepo } from './stages/prisma-fetch-repo.ts';
import { PrismaXbrlFetchRepo } from './stages/prisma-xbrl-fetch-repo.ts';
import { PrismaSignalsRepo } from './stages/prisma-signals-repo.ts';
import { runSignals } from './stages/signals.ts';
import { runDoctor } from './stages/doctor.ts';
import { PrismaDoctorRepo } from './stages/prisma-doctor-repo.ts';
import { loadSignalsConfig } from './signals/pat-surprise.ts';
import type { QualSignal } from './signals/qual.ts';
import { parseAnalystCsv, parseWatchlistCsv } from './watchlist/csv.ts';
import { PrismaStockRepo } from './watchlist/prisma-repo.ts';
import { runValuation } from './valuation/valuation.ts';
import { parseResultsXbrl } from './xbrl/parse.ts';
import { PrismaTenantRepo } from './tenants/prisma-repo.ts';
import { buildTenantDigests, coreWatchlist, loadTenantClients, loadTenants, readWatchlistIsins, resolveTenants } from './tenants/tenants.ts';
import { resolveFromBse } from './watchlist/resolve.ts';
import { type StockRow, Watchlist, WatchlistError } from './watchlist/watchlist.ts';

const USAGE = `usage (any command takes --db <name>: the same server as DATABASE_URL, another database, [a-z0-9_]+):
  ce watchlist list
  ce watchlist load [config/watchlist.csv]
  ce watchlist import <analyst.csv> [--date <YYYY-MM-DD>]  (bse_code,nse_symbol,isin,name,industry; every ISIN checked on
                                                       the BSE bhavcopy of that day or the last trading day before; a code
                                                       not traded then is checked up to 5 trading days back)
  ce watchlist sectors <analyst.csv>                   (CSV industry → stock.sector of stored stocks, by ISIN; DB only, 0 requests)
  ce watchlist add --nse <SYMBOL> --bse <CODE> [--isin <ISIN>] [--name <NAME>]   (ISIN/name looked up on BSE)
  ce watchlist rm <SYMBOL|CODE|ISIN>
  ce discover [--since <YYYY-MM-DD>] [--compare SYM,.. [--compare-day <YYYY-MM-DD>]] [--max-api N] [--save <rows.json>]
                                                      (D35: NSE's all-company list first, one request per IST day; then
                                                       BSE's market-wide list as a cross-check, <= bse.market_list_max_requests
                                                       api requests (D31/D32 marks); both filtered to the watchlist; cold: from
                                                       the last trading day; --since lowers the floor for a catch-up;
                                                       --compare: per-stock BSE listing of those stocks vs the NSE + BSE
                                                       union, counted apart (--compare-day: that IST day only); --max-api:
                                                       hard cap on every api.bseindia.com request of the run, compare
                                                       included; --save: BSE's raw rows, all scrips)
  ce discover --source nse [--since <YYYY-MM-DD>]     (NSE only, own marks)
  ce discover --source bse [--since <YYYY-MM-DD>] [--compare SYM,..] [--max-api N] [--save <rows.json>]   (BSE only, own marks; --compare vs stored BSE docs)
  ce run discover --since <YYYY-MM-DD>                (per-stock listing; fallback for named failures)
  ce nse list --since <YYYY-MM-DD> [--until <YYYY-MM-DD>] [--save <rows.json>] [--from <rows.json>]
                                                      (B-19: NSE per-stock listing of the watchlist; --from re-reads saved
                                                       rows instead of asking NSE, e.g. after a classifier change)
  ce dedupe                                           (B-19: link copies of one filing across BSE/NSE; prints the analysis
                                                       set and its duplicate count)
  ce run fetch [--first <N>] [--include-linked]       (non-OTHER docs not linked to another copy; --first: only the first
         [--ids <id,..> [--include-other]]            N by id; --include-linked: linked copies too, to verify links;
                                                       --ids: only those discovered docs, linked or not;
                                                       --include-other: named OTHER docs too, S41)
  --no-cooldown (discover, run fetch, run xbrl-fetch)  (D66, capped live checks: no D25 cool-down; the first 403 on any exchange
                                                       host stops the run, 0 retries, nothing more sent)
  ce run extract                                      (fetched docs → text pages + needs_ocr; each sha256 parsed once)
  ce extract --retry-failed                           (D122: failed extractions (no extraction row) again, with the tolerant
                                                       page-tree rebuild; a truncated download stays failed "re-fetch needed";
                                                       extraction only: no analysis, no LLM call, no exchange request)
  ce run ocr [--ids <id,..>]                          (D112: local OCR (pdftoppm 300 dpi + tesseract eng) of needs_ocr docs not tried
                                                       yet, newest filing first, ≤ 80 pages / 10 min each; ≥ 50 % pages with text →
                                                       the OCR text becomes the extraction, needs_ocr false; --ids: exactly those)
  ce run links                                        (B-11b, D23/D79: each extracted BSE or NSE TRANSCRIPT link letter → the one PDF URL
                                                       it prints, fetched once (0.5 req/s per company host, no other link followed),
                                                       stored and extracted; no/several URLs or a dead link: footer 'link only')
  ce run analyse [--backfill]                         (every prompts/**/*.yaml on the extracted docs it applies to; LLM calls;
                                                       RESULTS > TRANSCRIPT > AR > other until the cap; --backfill: budget_inr_backfill)
  ce run analyse [--backfill] --batch [--ids <id,..>] [--budget-inr <N>] [--dry-run] | --collect [--budget-inr <N>]
                                                      (D81, backfill / nightly sweep only: --batch sends every pending call as one Message
                                                       Batch at the batch price (50 %), reserved against the cap, stores the batch id and
                                                       exits; --collect reads ended batches: same zod check and cache keys, no repair; a
                                                       failed/expired item stays pending; client calls go in once their core is stored)
  ce run signals                                      (analyses → quote-checked qual signals; XBRL → quant; a re-run adds no duplicate)
  ce run xbrl <file.xml>...                          (results XBRL → metric; stock matched by scrip code)
  ce run xbrl-fetch                                   (B-07b: each new RESULTS filing's XBRL, NSE list first, else BSE (≤ 10 api
                                                       requests); fetched once, failed ones retried and listed in the footer)
  ce run xbrl-fetch --stocks <SYM,..> --quarter <YYYY-MM-DD> --max-requests <N>
                                                      (B-27: that quarter's XBRL for those stocks, RESULTS row or not; ≤ N BSE
                                                       requests in all; a stored quarter costs 0)
  ce run prices [--date <YYYY-MM-DD>]                 (D115: NSE bhavcopy of that trade date (default: the trading day before
                                                       today IST), BSE's file as the fallback when BSE is not paused)
  ce run valuation --date <YYYY-MM-DD>                (pe_ttm + market_cap from price_daily and metric)
  ce digest [--date <YYYY-MM-DD>] [--out <file.html>] [--pdf]  (DigestJSON → HTML file, no send; default today IST, data/digests/<date>.html;
                                                       after \`ce tenants sync\`: one per tenant, data/digests/<tenant>/<date>.html;
                                                       --pdf: also <date>-email.html + <date>.pdf, what serve sends (D111);
                                                       --out: only that file (several tenants: <name>-<tenant>.html); a path
                                                       inside data/digests is refused (D122: never overwrites a serve copy))
  ce tenants sync                                     (B-26: config/tenants.yaml → tenant tables; watchlist ISINs with no stock row listed;
                                                       B-27: the tenant's active client prompts → tenant_prompt)
  ce prompt test --tenant <id> --prompt <id> --last-quarter [--docs <id,..>] [--budget-inr <N>] [--out <file.md>]
                                                      (B-27: a client prompt (tenants/<id>/prompts/<id>.yaml) on the tenant's past
                                                       filings it applies to, filed in the last 92 days (or those ids), without
                                                       activating it: core output from the core cache only, no signal or digest
                                                       written; worst case printed first, nothing sent over the cap (default:
                                                       budget_inr_daily, counted for this run only); answers → --out (markdown))
  ce scenarios [--date <YYYY-MM-DD>] [--stocks SYM,..] [--budget-inr <N>] [--dry-run] [--out <file.md>]
                                                      (B-15: scenario_writer for the stocks that get a card on that day (or the
                                                       named ones, any score), from their stored signals in the 7-day window;
                                                       cached by (stock, sorted signal ids, prompt@version, model); worst case
                                                       printed first, nothing sent over the cap (default budget_inr_daily, this
                                                       run only) or with --dry-run; scenarios → --out (markdown))
  ce xbrl probe --stocks SYM,.. [--max-api N] [--max-www N] [--out <dir>]
                                                      (each stock's latest listed results XBRL, raw, saved to --out (default
                                                       test/fixtures/xbrl/bfsi) for a parser bead; BSE only; the list is shared
                                                       with backfill-history's cache of the IST day; caps default 1 per stock each)
  ce backfill-history [--quarters 8] [--stocks SYM,..] [--max-api 10] [--max-www 100] [--max-nse 60] [--nse-results <file>] [--dry-run [--groups N]]
                                                      (B-20, D74: each stock's last N listed quarters of results XBRL (BSE only,
                                                       D57); resumable: only missing quarters, lists reused for the IST day, parser
                                                       skips kept in data/backfill/skips.json; per-run caps per host; --dry-run
                                                       prints the request math and sends nothing)
  ce backfill --quarters <N>                      (discover from today − (N × 92 + 30) days → fetch → extract → analyse --backfill
                                                       → signals → digest; per-document failures go on to the footer, D44;
                                                       a source block or billing/auth/budget STOP ends it)
  ce backfill --quarters <N> --dry-run [--since <YYYY-MM-DD>] [--bytes-per-page 3000] [--max-doc-bytes 140000]
                                                      (the NSE-first chain (D35) with requests per stage and the LLM calls and
                                                       D39 worst case ₹ per prompt; 0 requests, 0 LLM calls)
  ce eval [--model <id>] [--dry-run] [--skip-rules R-Q,R-G] [--dir eval/filings]
                                                      (B-25: the core prompts on each labelled filing, from the analysis cache when
                                                       (sha, prompt@version, model) is stored, else under budget_inr_daily (D39);
                                                       signal recall / precision (D77 match), evidence-match %, metrics vs XBRL,
                                                       new ₹; a filing whose document is not stored is listed, not scored)
  ce eval draft [--n 30] [--dir eval/filings]          (B-25: n stored top-50 filings (results, transcripts, decks) → one YAML each with
                                                       the model's cached signals as 'proposed'; .review/eval-labels.md to mark; a file
                                                       already labelled is never overwritten, an earlier 'proposed' is kept when the
                                                       new one is empty; DB only, 0 requests, 0 LLM calls)
  ce audit --days <N> [--sample 20] [--seed <N>] [--max-api 10] [--no-cooldown]
                                                      (B-21: random active stocks' per-stock BSE listing (RESULTS / TRANSCRIPT / AR,
                                                       last N days) vs the stored docs, D35 union; misses printed; a stock over the
                                                       api cap is listed as not audited; the first 403 stops it)
  ce g0 --run <N>                                     (appends to handoffs/G0-runs.md)
  ce nse probe --date <YYYY-MM-DD> [--max-nse <n>]    (B-19: homepage warm-up, then ≤ 3 all-company announcement calls:
                                                       that day, the day + the one before, and one symbol; prints the shape;
                                                       --max-nse: ≤ n www.nseindia.com requests incl. warm-up, no retry)
  ce doctor                                           (B-18: invariants I1–I7 PASS/FAIL, keys set or not, today's spend; exit 1 on a FAIL;
                                                       no exchange or LLM request)
  ce feedback import <file> [--tenant t] [--date YYYY-MM-DD]
                                                      (D120: a pasted reply to "Rate today's cards": lines SYMBOL: Y/N; date from
                                                       the subject unless --date; unknown symbols / unreadable answers listed, not
                                                       guessed; the same reply imported twice adds nothing)
  ce feedback report                                  (D120: Y / N counts per card, per tenant, per signal type; no weights)
  ce shadow-report [--days N]                         (D92: per IST day of the last N (default 2): BSE requests per host and slot vs the
                                                       daily caps, blocks, XBRL ingested, filings found only on BSE; 0 requests)
  ce serve                                            (B-17: node-cron (Asia/Kolkata) → pg-boss jobs: sweep 05:30 = discover → fetch
                                                       → xbrl → extract → links → analyse → signals; discover 12:30 and 18:30 = discover
                                                       → fetch → xbrl → extract → links; bhavcopy 07:30 = prices, then the digest, sent once per date;
                                                       every exchange job under the run lock; runs until Ctrl+C)`;

const G0_LOG = 'handoffs/G0-runs.md';
const EVAL_DIR = 'eval/filings';
const EVAL_SHEET = '.review/eval-labels.md';
/** A printed ₹ (incl GST) as its three figures: $ (API, pre-GST), ₹ at usd_inr, ₹ incl GST. */
const money = (inr: number) => {
  const s = loadLlmSettings();
  return fmtFigures(s, figuresFromInrGst(s, inr), 2);
};
const pct = (x: number) => `${(x * 100).toFixed(1)} %`;
const API_HOST = 'api.bseindia.com';
const NSE_HOSTS = ['www.nseindia.com', 'nsearchives.nseindia.com'];
type Db = ReturnType<typeof createDb>;
const NAME_WARNINGS = 'data/watchlist-name-warnings.tsv'; // bse_code, CSV name, BSE name (gitignored)
const G0_HEADER = `# G0 source gate runs (05-plan: >= 95 % of 20 seed stocks list >= 1 RESULTS filing in the last 120 days; 3 runs on 2 different days)

| run | at | stocks with RESULTS | % | misses |
|---|---|---|---|---|
`;

const OPTIONS = {
  nse: { type: 'string' }, bse: { type: 'string' }, isin: { type: 'string' }, name: { type: 'string' },
  since: { type: 'string' }, compare: { type: 'string' }, 'compare-day': { type: 'string' }, run: { type: 'string' }, first: { type: 'string' }, date: { type: 'string' },
  until: { type: 'string' }, save: { type: 'string' }, from: { type: 'string' }, source: { type: 'string' }, 'include-linked': { type: 'boolean' }, 'include-other': { type: 'boolean' },
  backfill: { type: 'boolean' }, out: { type: 'string' }, quarters: { type: 'string' },
  tenant: { type: 'string' }, prompt: { type: 'string' }, 'last-quarter': { type: 'boolean' }, docs: { type: 'string' }, ids: { type: 'string' }, stocks: { type: 'string' }, quarter: { type: 'string' }, 'max-requests': { type: 'string' }, 'budget-inr': { type: 'string' },
  'no-cooldown': { type: 'boolean' }, db: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'skip-rules': { type: 'string' }, 'no-scenarios': { type: 'boolean' }, routing: { type: 'boolean' }, pdf: { type: 'boolean' },
  'max-api': { type: 'string' }, 'max-www': { type: 'string' }, 'max-nse': { type: 'string' }, 'nse-results': { type: 'string' }, groups: { type: 'string' },
  days: { type: 'string' }, sample: { type: 'string' }, seed: { type: 'string' },
  model: { type: 'string' }, n: { type: 'string' }, dir: { type: 'string' }, 'bytes-per-page': { type: 'string' }, 'max-doc-bytes': { type: 'string' },
  batch: { type: 'boolean' }, collect: { type: 'boolean' }, 'retry-failed': { type: 'boolean' },
} as const;

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  const [group, cmd, arg] = positionals;
  if (group === 'nse' && cmd === 'probe') return nseProbe(values.date, values);
  const groups = ['watchlist', 'run', 'xbrl', 'g0', 'discover', 'nse', 'dedupe', 'digest', 'backfill', 'backfill-history', 'doctor', 'tenants', 'serve', 'prompt', 'scenarios', 'eval', 'audit', 'shadow-report', 'feedback'];
  const noCmd = ['g0', 'discover', 'dedupe', 'digest', 'backfill', 'backfill-history', 'doctor', 'serve', 'scenarios', 'eval', 'audit', 'shadow-report'];
  if (!groups.includes(group ?? '') || (!noCmd.includes(group!) && !cmd)) {
    console.error(USAGE);
    return 2;
  }

  const db = createDb();
  const wl = new Watchlist(new PrismaStockRepo(db));
  try {
    const blobs = new LocalBlobStore(process.env.BLOB_DIR || 'data/blobs');
    // D66: capped live checks pass --no-cooldown; the first 403 on any exchange host stops the run (0 retries, no cool-down).
    const over = values['no-cooldown'] ? noCooldown(new BlockStop()) : {};
    const bseCfg = loadSourcesConfig().bse;
    const bseOn = bseCfg.enabled; // D90: off = each BSE step logs one line and is skipped
    // D92: budgeted mode (both daily caps set): every BSE request of this process counts in bse_request, shared with other jobs
    const budget = bseOn && bseCfg.daily_api_cap !== undefined && bseCfg.daily_www_cap !== undefined
      ? new BseBudget(new PrismaBseRequestStore(db), { api: bseCfg.daily_api_cap, www: bseCfg.daily_www_cap })
      : null;
    setBseBudget(budget);
    // true = run this BSE use now; false = BSE off; a string = why not in the running serve job (D92: 12:30 / 18:30 are NSE only)
    const bseFor = (use: BseUse): boolean | string =>
      !bseOn ? false : bseUseAllowed(budget?.context.job ?? null, use, { crosscheck: bseCfg.sweep_crosscheck_max_api > 0 }) ? true : `BSE not used in the serve ${budget!.context.job} job (D92)`;
    const inSweep = () => budget?.context.job === 'sweep';
    // One function per stage, shared by `ce run <stage>`, `ce digest` and `ce backfill`; each returns ok.
    const stage = {
      discover: (since: Date) => bseStage(bseFor('per-stock'), 'discover (per-stock BSE)', async () => {
        const trap = trapBlocks(new BseSource(bseClient(undefined, {}, over)));
        const r = await runDiscover({ source: trap.source, stocks: await wl.list(), repo: new PrismaDiscoverRepo(db), since });
        console.error(`discover: job_run ${r.jobRunId} ok=${r.ok} listed=${r.nIn} inserted=${r.nOut} reclassified=${r.reclassified}${r.error ? ` error=${r.error}` : ''}`);
        trap.rethrow(); // D44: a block is stage-level (STOPPED), other per-stock errors are not
        return r.ok;
      }, true),
      fetch: async (first?: number, includeLinked?: boolean, ids?: number[], includeOther?: boolean) => {
        const bseHttp = bseClient(undefined, {}, over);
        const nseHttp = loadSourcesConfig().nse?.enabled ? nseClient(undefined, over) : null;
        const traps = [trapBlocks(new BseSource(bseHttp)), ...(nseHttp ? [trapBlocks(new NseSource(nseHttp, undefined, { session: nseSession() }))] : [])];
        const sources: Record<string, FilingSource> = { bse: traps[0]!.source, ...(traps[1] ? { nse: traps[1].source } : {}) };
        const r = await runFetch({ repo: new PrismaFetchRepo(db), sources, blobs, first, includeLinked, ids, includeOther, skipSources: bseFor('fetch') === true ? [] : ['bse'] });
        console.error(
          `fetch: job_run ${r.jobRunId} ok=${r.ok} to_fetch=${r.nIn} fetched=${r.nOut} failed=${r.failed} ` +
            `bytes_downloaded=${r.bytesDownloaded} bytes_written=${r.bytesWritten}${r.error ? ` error=${r.error}` : ''}`,
        );
        const hosts = [['www.bseindia.com', bseHttp], ['api.bseindia.com', bseHttp], ...NSE_HOSTS.map((h) => [h, nseHttp] as const)] as const;
        console.log(hosts.map(([h, c]) => `${h} requests: ${c?.requests(h) ?? 0}`).join('; '));
        await dedupe(db); // sha256 links need the bytes
        for (const t of traps) t.rethrow(); // D44: a block is stage-level (STOPPED); a bad document is not
        return r.ok;
      },
      /** B-07b: the results XBRL of each new RESULTS filing (BSE per scrip, capped, D35/D57), ingested once. */
      xbrl: () => bseStage(bseFor('xbrl'), 'xbrl (BSE results XBRL, D57)', async () => {
        const bseHttp = bseClient(undefined, {}, over);
        // a block is thrown by the stage after its job_run is written (STOPPED)
        // D92: the sweep tries only new results filings (last 7 days); the B-20 history is not part of `ce serve`
        const filedSince = inSweep() ? new Date(Date.now() - 7 * 86_400_000) : undefined;
        const r = await runXbrlFetch({ repo: new PrismaXbrlFetchRepo(db), metrics: new PrismaMetricRepo(db), bse: new BseSource(bseHttp), filedSince });
        console.error(`xbrl: job_run ${r.jobRunId} ok=${r.ok} pending=${r.nIn} ingested=${r.nOut} skipped=${r.skipped} failed=${r.failed} metric_rows=${r.rows}${r.error ? ` error=${r.error}` : ''}`);
        console.log(['www.bseindia.com', 'api.bseindia.com'].map((h) => `${h} requests: ${bseHttp.requests(h)}`).join('; '));
        return r.ok;
      }, true),
      extract: async (retryFailed = false) => {
        const r = await runExtract({ repo: new PrismaExtractRepo(db), extractor: new PdfExtractor(blobs), blobs, retryFailed });
        console.error(`extract: job_run ${r.jobRunId} ok=${r.ok} to_extract=${r.nIn} extracted=${r.nOut} failed=${r.failed} needs_ocr=${r.needsOcr}${retryFailed ? ` retried=${r.retried} recovered=${r.recovered}` : ''}`);
        return (r.nOut ? await dedupe(db) : true) && r.ok; // D91: text links need the extracted text
      },
      /** D112: local OCR of needs_ocr documents; in the sweep it stops at `deadline` (07:15 IST) and the rest waits. */
      ocr: async (o: { ids?: number[]; deadline?: Date } = {}) => {
        if (!ocrAvailable()) {
          console.error('ocr: pdftoppm/tesseract (eng) not found; skipped (the image installs them)');
          return true;
        }
        const r = await runOcr({ repo: new PrismaOcrRepo(db, blobs), engine: new TesseractEngine(), ...o });
        console.error(`ocr: job_run ${r.jobRunId} ok=${r.ok} to_ocr=${r.nIn} done=${r.nOut} recovered=${r.recovered} not_recovered=${r.notRecovered} deferred=${r.deferred}${r.error ? ` error=${r.error}` : ''}`);
        return r.ok;
      },
      /** B-11b (D23): each BSE transcript link letter's one printed PDF, fetched once (own PoliteClient per company host), then extracted. */
      links: async () => {
        const cfg = loadSourcesConfig().bse;
        const fetcher = new PoliteLinkFetcher({ userAgent: cfg.user_agent, minIntervalMs: intervalMs(0.5), retries: 2, backoffMs: 2000 });
        // a 403 is thrown by the stage after its job_run is written (STOPPED)
        const r = await runLinkFetch({ repo: new PrismaLinkFetchRepo(db), blobs, fetcher });
        console.error(`links: job_run ${r.jobRunId} ok=${r.ok} letters_read=${r.nIn} fetched=${r.nOut} link_only=${r.linkOnly} transcripts=${r.transcripts} failed=${r.failed}${r.error ? ` error=${r.error}` : ''}`);
        console.log(`company requests: ${Object.entries(r.requests).map(([h, n]) => `${h} ${n}`).join(', ') || '0'}`);
        return (r.nOut ? await stage.extract() : true) && r.ok;
      },
      analyse: async (backfill: boolean) => {
        // Read on every run: a new or bumped YAML needs no code change (B-10); an invalid one is skipped and listed (D38).
        const { prompts, skipped } = loadPromptRegistry();
        const settings = loadLlmSettings();
        const cap = budgetFor(settings, backfill); // B-14: both caps live in config/settings.yaml
        const llm = new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: cap }, spend: new PrismaSpendRepo(db) });
        const stageRepo = new PrismaAnalyseStageRepo(db, blobs);
        const analyses = new PrismaAnalysisRepo(db);
        const r = await runAnalyse({ prompts, skippedPrompts: skipped, llm, repo: stageRepo, analyses });
        console.error(`analyse: job_run ${r.jobRunId} ok=${r.ok} docs=${r.nIn} analysed=${r.nOut} llm_calls=${r.llmCalls}${r.error ? ` error=${r.error}` : ''}`);
        // B-27: then each tenant's active client prompts on its own stocks' documents (scope = tenant, layer client)
        const clients = loadTenantClients(loadTenants(), prompts);
        if ([...clients.values()].some((c) => c.length)) {
          const tenants = (await new PrismaTenantRepo(db).load()).map((t) => ({ ...t, clients: clients.get(t.id) ?? [] }));
          const c = await runClientAnalyse({ tenants, cores: prompts, llm, repo: stageRepo, analyses });
          for (const [t, n] of Object.entries(c.byTenant)) if (clients.get(t)?.length) console.error(`  client ${t}: new=${n.new} cached=${n.cached} failed=${n.failed}`);
          for (const e of c.errors) console.error(`    WARNING client: ${e}`);
        }
        for (const [p, c] of Object.entries(r.byPrompt)) console.error(`  ${p}: new=${c.new} cached=${c.cached} failed=${c.failed}`);
        console.error(`  prompt files skipped: ${r.skippedPrompts.length}`);
        // D122 (1): the same count as the digest footer (analysable types only, no linked copies); the stage's own figure is what this run left
        console.error(`  cap ₹${cap}${backfill ? ' (backfill)' : ''}; backlog (deferred, budget): ${await countBacklog(db, promptDocInfo(prompts).analysedDocTypes, new Date())}${r.backlog ? ` (this run stopped at the cap with ${r.backlog} left)` : ''}`);
        for (const x of r.skippedPrompts) console.error(`    WARNING: ${x}`);
        return r.ok;
      },
      /** D81: `--batch` submits every pending call as one Message Batch (batch price) and exits; `--collect` stores the results. */
      analyseBatch: async (backfill: boolean, mode: 'batch' | 'collect', x: { ids?: number[]; dryRun?: boolean; capInr?: number } = {}) => {
        const { prompts, skipped } = loadPromptRegistry();
        for (const w of skipped) console.error(`WARNING: prompt file skipped: ${w}`);
        const settings = loadLlmSettings();
        const cap = x.capInr ?? budgetFor(settings, backfill);
        const clients = loadTenantClients(loadTenants(), prompts);
        const tenants = [...clients.values()].some((c) => c.length) ? (await new PrismaTenantRepo(db).load()).map((t) => ({ ...t, clients: clients.get(t.id) ?? [] })) : [];
        const o = { prompts, tenants, settings: { ...settings, budget_inr_daily: cap }, api: new AnthropicBatchApi(), batches: new PrismaBatchRepo(db), repo: new PrismaAnalyseStageRepo(db, blobs), analyses: new PrismaAnalysisRepo(db), spend: new PrismaSpendRepo(db) };
        const fig = (inr: number) => fmtFigures(settings, figuresFromInrGst(settings, inr), 2);
        if (mode === 'batch') {
          const r = await submitBatch({ ...o, ids: x.ids, dryRun: x.dryRun });
          const what = x.dryRun ? 'DRY RUN, nothing sent' : r.batchId ? `batch ${r.batchId} submitted` : 'nothing submitted';
          console.error(`analyse --batch${x.ids ? ` --ids ${x.ids.join(',')}` : ''}: ${what}: ${r.submitted} call(s); cached ${r.cached}; in an open batch ${r.open}; client calls waiting for their core output ${r.waitingForCore}; backlog (cap) ${r.backlog}`);
          console.error(`  worst case, batch price:  ${fig(r.reserveInr)}`);
          console.error(`  worst case, sent directly: ${fig(r.reserveStandardInr)}`);
          console.error(`  cap ₹${cap} incl ${Math.round(settings.gst * 100)}% GST${backfill ? ' (backfill)' : ''}; collect with: ce run analyse${backfill ? ' --backfill' : ''} --collect`);
          return true;
        }
        const r = await collectBatch(o);
        console.error(`analyse --collect: ${r.collected} batch(es) read, ${r.inProgress} still in progress; stored ${r.stored}; pending again ${r.failed}; spent ${fig(r.costInr)}`);
        for (const e of r.errors) console.error(`    WARNING batch: ${e}`);
        return true;
      },
      signals: async () => {
        const r = await runSignals({ repo: new PrismaSignalsRepo(db, blobs, new Map(loadPromptRegistry().prompts.map((p) => [p.id, p.version]))), config: loadSignalsConfig() });
        console.error(`signals: job_run ${r.jobRunId} ok=${r.ok} candidates=${r.nIn} inserted=${r.inserted} qual=${r.qual} quant=${r.quant} qual_dropped=${r.droppedQual} retired=${r.retired}${Object.keys(r.retiredRules).length ? ` (${Object.entries(r.retiredRules).map(([c, n]) => `${c} ${n}`).join(", ")})` : ""} unretired=${r.unretired} merged=${r.merged} stock_mismatch=${r.flaggedDocs} mismatch_cleared=${r.unflaggedDocs}${r.error ? ` error=${r.error}` : ''}`);
        return r.ok;
      },
      digest: async (date?: string, outFile?: string) => (await stage.digestFiles(date, outFile)).ok,
      /** B-16: one DigestJSON (D16) → react-email HTML per tenant, written to files; never sent here (`ce serve` sends, B-17). */
      digestFiles: async (date?: string, outFile?: string, routing = false) => {
        const forDate = date ?? istDate(new Date());
        const now = date ? new Date(`${forDate}T07:30:00+05:30`) : new Date();
        const ds = loadDigestSettings();
        const llmSettings = loadLlmSettings();
        const registry = loadPromptRegistry();
        const loaded = await loadDigestData(db, { forDate, now, capInr: llmSettings.budget_inr_daily, skippedPrompts: registry.skipped, staleDays: ds.staleDays, bseCaps: budget?.caps ?? null, ...promptDocInfo(registry.prompts), fx: { usdInr: llmSettings.usd_inr, gst: llmSettings.gst } });
        const { signals } = loaded;
        let { footer } = loaded;
        // B-26: one digest per synced tenant (only its stocks); none synced → the single digest as before
        const tenantRepo = new PrismaTenantRepo(db);
        const tenants = await tenantRepo.load();
        // B-27: each tenant's client-layer answers (documents of the 7-day signal window) go on its own cards only
        const specs = loadTenants();
        const clients = loadTenantClients(specs, loadPromptRegistry().prompts);
        const client = await new PrismaClientDocRepo(db, blobs).sections(tenants.map((t) => ({ ...t, clients: clients.get(t.id) ?? [] })), new Date(now.getTime() - 7 * 86_400_000));
        // D67 (3): checklist blocks of stocks without a card follow the tenant's watchlist order (top-50 = market cap)
        const isins = new Map(specs.map((t) => [t.id, readWatchlistIsins(t.watchlistPath)]));
        let digests: { tenantId: string | null; digest: DigestJSON; out: string }[] = tenants.length
          ? buildTenantDigests({ tenants: tenants.map((t) => ({ ...t, isins: isins.get(t.id) })), stocks: await tenantRepo.stocks(), forDate, now, signals, footer, ...ds, client }).map((d) => ({ ...d, out: '' }))
          : [{ tenantId: null, digest: buildDigest({ forDate, now, signals, footer, ...ds }), out: '' }];
        // D122 (3): --out writes only there (refused inside the serve dir); without it, the serve paths
        const outs = digestOutPaths({ tenantIds: digests.map((d) => d.tenantId), forDate, outFile });
        digests = digests.map((d, i) => ({ ...d, out: outs[i]! }));
        // B-15: bull/base/bear + what to check next for every card's stock (one call per new signal set, shared by tenants)
        const cardSymbols = [...new Set(digests.flatMap((d) => d.digest.cards.map((c) => c.stock.symbol)))];
        const steps = digestSteps({ routing, noScenarios: values['no-scenarios'] === true, cards: cardSymbols.length, hasKey: !!process.env.ANTHROPIC_API_KEY });
        if (!steps.scenarios) console.error(`scenarios: ${steps.note}`);
        else {
          const { bySymbol } = await scenarios(db, signals, now, { symbols: cardSymbols, cardThreshold: ds.cardThreshold, spend: new PrismaSpendRepo(db) });
          digests = digests.map((d) => ({ ...d, digest: withScenarios(d.digest, bySymbol) }));
          // D122 (4): the spend read again after scenario_writer ran, so the ops footer includes it
          const spend = await loadSpend(db, forDate);
          footer = { ...footer, ...spend };
          digests = digests.map((d) => ({ ...d, digest: { ...d.digest, footer: { ...d.digest.footer, ...spend } } }));
        }
        // D119: each card new or repeat against its tenant's previous sent digest (a repeat collapses to one line)
        const prev = await loadPreviousDigests(db, forDate);
        digests = digests.map((d) => ({ ...d, digest: markRepeats(d.digest, prev.get(d.tenantId ?? '-') ?? null) }));
        let ok = true;
        const emails: (TenantEmail & { digest: DigestJSON })[] = [];
        const stockCount = new Map(tenants.map((t) => [t.id, t.stockIds.length]));
        for (const { tenantId, digest, out } of digests) {
          const html = await renderEmailHtml(digest, { bar: ds.cardThreshold });
          emails.push({ tenantId, stockCount: tenantId ? (stockCount.get(tenantId) ?? 0) : 1, subject: liveSubject(forDate, digest.cards.length), html, digest }); // D116: no tenant id
          if (steps.writeFiles) {
            mkdirSync(dirname(out), { recursive: true });
            writeFileSync(out, html);
          }
          if (steps.writeFiles && values.pdf) { // D111 preview: what serve would send (short email + PDF), never sent here
            const e = await composeDigestEmail({ digest, tenantId, stockCount: tenantId ? (stockCount.get(tenantId) ?? 0) : 0, bar: ds.cardThreshold, renderPdf: systemPdf(), feedbackTo: process.env.SMTP_USER || undefined });
            const base = out.replace(/\.html$/, '');
            writeFileSync(`${base}-email.html`, e.html);
            if (e.attachments[0]) writeFileSync(`${base}.pdf`, e.attachments[0].content);
            console.error(`digest ${forDate}: preview -> ${base}-email.html (${Buffer.byteLength(e.html)} bytes)${e.attachments[0] ? `, ${base}.pdf (${e.attachments[0].content.length} bytes)` : ` (no PDF: ${e.fallback})`}`);
          }
          const width = widthProblems(html);
          console.error(`digest ${forDate}${tenantId ? ` tenant=${tenantId}` : ''}: cards=${digest.cards.length} new=${digest.cards.filter((c) => c.seen === 'new').length} repeat=${digest.cards.filter((c) => c.seen === 'repeat').length} checklist_updates=${digest.checklistUpdates?.length ?? 0} overflow=${digest.overflow.length} failed=${digest.footer.failed.length} needs_ocr=${digest.footer.needsOcr.length} backlog=${digest.footer.backlog} stale=${digest.footer.staleStocks.length} discovered=${digest.footer.discovered} width_problems=${width.length} -> ${steps.writeFiles ? out : '(not written, --routing)'}`);
          for (const w of width) console.error(`  WARNING width: ${w}`);
          ok &&= width.length === 0;
        }
        return { ok, emails, row: digestRow(digests, footer) };
      },
      /** D35: NSE's all-company list first, then BSE's market-wide list as a capped cross-check, from the stored marks. */
      discoverAll: async (since: string | undefined, save?: string, caps: MarketCaps = {}) => {
        const stocks = await wl.list();
        const nseOk = loadSourcesConfig().nse?.enabled ? await discoverNse(db, stocks, since, over) : (console.error('NSE is off in config/sources.yaml; BSE only'), false);
        // D92: in the sweep the cross-check gets sweep_crosscheck_max_api of the day's api cap
        const bse = await bseStage(bseFor('crosscheck'), 'discover cross-check (BSE market list, D35)', () => discoverMarket(db, stocks, since, save, over, inSweep() ? { maxApi: bseCfg.sweep_crosscheck_max_api } : caps), null);
        return { stocks, nseOk, bse };
      },
      // D115: the NSE bhavcopy first (1 request per trading day); BSE's price file only as the fallback, when BSE is allowed in
      // this job and not paused (D113). `date` (manual) = the trade date to load; serve = the trading day before today (IST).
      prices: async (date?: string) => {
        const nseCfg = loadSourcesConfig().nse;
        const nse = nseCfg?.enabled ? new NseSource(nseClient(nseCfg, { ...over, retries: 1 }), undefined, { session: nseSession() }) : null;
        const today = budget ? await budget.usage() : null;
        const r = await runDailyPrices({
          runDate: istDate(new Date()),
          tradeDate: date,
          holidays: nseCfg?.trading_holidays ?? [],
          stocks: await wl.list(),
          repo: new PrismaPriceRepo(db),
          nse: { fetchBhavcopy: (day) => (nse ? nse.downloadBhavcopy(day) : Promise.reject(new Error('NSE off in config/sources.yaml'))) },
          bse: bseFor('prices') === true ? new BseSource() : null,
          bsePaused: today?.blockedAt ? pauseLine(today) : null,
          jobLog: new PrismaJobLog(db),
          log: console.error,
        });
        return r.ok;
      },
    };
    const exit = (ok: boolean) => (ok ? 0 : 1);

    if (group === 'run' && cmd === 'discover') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(values.since ?? '')) throw new WatchlistError('--since YYYY-MM-DD is required');
      return exit(await stage.discover(new Date(`${values.since}T00:00:00+05:30`)));
    }
    if (group === 'serve') {
      // D92: under the BSE budget a BSE stop ends that BSE step, not the job (NSE, analyse and signals still run)
      let sweepSlot: string | null = null; // D112: the sweep's OCR stops at 07:15 IST of its slot date
      const soft = (what: string, run: () => Promise<boolean>) => softBse(budget !== null, `${budget?.context.job ?? 'serve'} ${what}`, run);
      return await serve(db, {
        begin: (name, slot) => {
          if (budget) budget.context = { job: name, slot };
          sweepSlot = name === 'sweep' ? slot : null;
        },
        discover: () => soft('discover', async () => {
          const r = await stage.discoverAll(undefined);
          const linked = await dedupe(db);
          return r.nseOk && (r.bse?.ok ?? true) && linked;
        }),
        fetch: () => soft('fetch', () => stage.fetch()),
        xbrl: () => soft('xbrl', stage.xbrl),
        extract: stage.extract,
        links: stage.links,
        ocr: () => stage.ocr(sweepSlot ? { deadline: sweepOcrDeadline(sweepSlot.slice(0, 10)) } : {}),
        analyse: () => stage.analyse(false),
        signals: stage.signals,
        prices: () => soft('prices', () => stage.prices()),
        digest: async (date) => {
          const built = await stage.digestFiles(date);
          await recordDigest(db, date, built.row); // D109: the row keeps the counts of what was built (before the send claim)
          let smtp: SmtpEnv;
          try {
            smtp = smtpFromEnv();
          } catch (err) {
            console.error(`digest ${date}: not sent: ${err instanceof Error ? err.message : String(err)}`);
            return built.ok;
          }
          // D96: shadow (all to SMTP_USER, [SHADOW <tenant>]) unless delivery.live; addresses are never logged
          // D116: live = one email per DIGEST_TO_* entry + one [COPY <tenant>] to SMTP_USER; a failed recipient does not stop the rest
          // D111: short email + the full digest as a PDF; a failed or slow (> 60 s) render sends the full HTML email instead
          const emails = async () => {
            const composed = [];
            for (const e of built.emails) composed.push({ ...e, ...(await composeDigestEmail({ digest: e.digest, tenantId: e.tenantId, stockCount: e.stockCount, bar: loadDigestSettings().cardThreshold, renderPdf: systemPdf(), feedbackTo: smtp.user })) }); // D120: reply address at render time, never logged
            return routeEmails({ emails: composed, live: loadDeliverySettings().live, smtpUser: smtp.user });
          };
          await sendDigestOnce({ repo: new PrismaDigestSendRepo(db), forDate: date, emails, send: (subject, html, e) => sendEmail(smtp, subject, html, e) });
          return built.ok;
        },
      });
    }
    if (group === 'shadow-report') {
      const n = positiveInt(values.days, '--days', 2);
      const caps = budget?.caps ?? { api: bseCfg.daily_api_cap ?? 0, www: bseCfg.daily_www_cap ?? 0 };
      for (const l of renderShadowReport(await loadShadowDays(db, new Date(), n), caps, n)) console.log(l);
      return 0;
    }
    if (group === 'doctor') {
      const analysedDocTypes = new Set(loadPromptRegistry().prompts.flatMap((p) => p.appliesTo));
      const delivery = { ...loadDeliverySettings(), tenants: (await new PrismaTenantRepo(db).load()).map((t) => ({ id: t.id, stockCount: t.stockIds.length })) };
      const bse = budget ? await budget.usage() : null; // D113: the BSE pause as INFO
      const r = await runDoctor({ repo: new PrismaDoctorRepo(db, blobs), now: new Date(), caps: loadLlmSettings(), analysedDocTypes, delivery, bse });
      for (const l of r.lines) console.log(l);
      return r.exitCode;
    }
    if (group === 'tenants' && cmd === 'sync') {
      const repo = new PrismaTenantRepo(db);
      const { tenants, missing } = resolveTenants(loadTenants(), await repo.stocks());
      const clients = loadTenantClients(tenants, loadPromptRegistry().prompts);
      await repo.sync(tenants, tenants.flatMap((t) => (clients.get(t.id) ?? []).map((c, i) => ({ tenantId: t.id, promptId: c.id, version: c.version, yaml: readFileSync(t.promptPaths[i]!, 'utf8') }))));
      for (const t of tenants) console.log(`tenant ${t.id}: ${t.stockIds.length} stocks (${t.watchlist})`);
      for (const m of missing) console.log(`  missing: ${m.tenantId} ${m.isin} (no stock row; run ce watchlist import first)`);
      console.log(`core watchlist: ${coreWatchlist(tenants).size} stocks; missing ${missing.length}`);
      return 0;
    }
    if (group === 'prompt' && cmd === 'test') return await promptTest(db, blobs, values);
    if (group === 'scenarios') return await scenariosCmd(db, values);
    if (group === 'audit') return await audit(db, await wl.list(), values, over);
    if (group === 'feedback' && cmd === 'import') {
      if (!arg) throw new WatchlistError('ce feedback import <file>: the pasted reply text');
      if (values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new WatchlistError('--date must be YYYY-MM-DD');
      const r = await importFeedback({ repo: new PrismaFeedbackRepo(db), text: readFileSync(arg, 'utf8'), date: values.date, tenant: values.tenant });
      console.log(`feedback ${r.date} tenant=${r.tenant}: votes read ${r.votes.length} (Y ${r.votes.filter((v) => v.vote === 'Y').length}, N ${r.votes.filter((v) => v.vote === 'N').length}); rows added ${r.inserted}${r.inserted < r.votes.length ? ` (${r.votes.length - r.inserted} already imported)` : ''}`);
      for (const l of r.unknown) console.log(`  skipped, unknown symbol: ${l}`);
      for (const l of r.unreadable) console.log(`  skipped, unreadable answer: ${l}`);
      return 0;
    }
    if (group === 'feedback' && cmd === 'report') {
      console.log(await feedbackReportFrom(new PrismaFeedbackRepo(db)));
      return 0;
    }
    if (group === 'eval' && cmd === 'draft') return await evalDraft(db, blobs, values);
    if (group === 'eval' && !cmd) return await evalCmd(db, blobs, values);
    if (group === 'digest') {
      if (values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new WatchlistError('--date must be YYYY-MM-DD');
      if (!values.routing) return exit(await stage.digest(values.date, values.out));
      // D96: who the serve digest would go to, by label only (no address, no send, no LLM call, no file)
      const built = await stage.digestFiles(values.date, values.out, true);
      const shown = new Set<string | null>(); // D116: one line per tenant (its first email: recipient 1 or the shadow copy)
      for (const e of routeEmails({ emails: built.emails, live: loadDeliverySettings().live, smtpUser: '(SMTP_USER)', log: console.log })) {
        if (shown.has(e.tenantId)) continue;
        shown.add(e.tenantId);
        console.log(`routing: ${e.tenantId ?? '-'} -> ${e.label} | subject: ${e.subject}`);
      }
      return exit(built.ok);
    }
    if (group === 'backfill-history') return await backfillHistory(db, values, over);
    if (group === 'xbrl' && cmd === 'probe') return await xbrlProbe(db, values, over);
    if (group === 'backfill') {
      // D41 (6) / D42 / D44: discover → fetch → extract → analyse (backfill cap) → signals → digest; only stage-level errors stop it.
      const quarters = Number(values.quarters);
      if (!(Number.isInteger(quarters) && quarters > 0)) throw new WatchlistError('--quarters <N> is required');
      if (values['dry-run']) return await backfillDryRun(db, blobs, quarters, values);
      return exit(
        await runBackfill({
          quarters, now: new Date(), discover: stage.discover, fetch: () => stage.fetch(), extract: stage.extract, links: stage.links,
          analyse: () => stage.analyse(true), signals: stage.signals, digest: () => stage.digest(),
        }),
      );
    }
    if (group === 'discover') {
      if (values.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.since)) throw new WatchlistError('--since must be YYYY-MM-DD');
      const since = values.since?.replaceAll('-', '');
      const compareDay = values['compare-day'];
      if (compareDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(compareDay)) throw new WatchlistError('--compare-day must be YYYY-MM-DD');
      const caps: MarketCaps = values['max-api'] === undefined ? {} : { maxApi: positiveInt(values['max-api'], '--max-api', 10), reserve: values.compare?.split(',').length ?? 0 };
      if (values.source === 'nse') {
        const ok = await discoverNse(db, await wl.list(), since, over);
        return (await dedupe(db)) && ok ? 0 : 1;
      }
      if (values.source === 'bse') {
        if (!bseOn) return bseStage(false, 'discover --source bse', async () => 0, 0);
        const r = await discoverMarket(db, await wl.list(), since, values.save, over, caps);
        const code = r.ok && values.compare ? await compareUnion(db, r, await wl.list(), values.compare, 'bse', compareDay) : r.ok ? 0 : 1;
        await dedupe(db);
        return code;
      }
      if (values.source !== undefined) throw new WatchlistError('--source must be bse or nse');
      // D35: NSE's all-company list is primary; BSE's market-wide list runs after it as a capped cross-check.
      const { stocks, nseOk, bse } = await stage.discoverAll(since, values.save, caps);
      let code = nseOk && (bse?.ok ?? true) ? 0 : 1;
      if (values.compare) {
        if (!bse) console.error(`${BSE_OFF}: --compare skipped`);
        else if ((await compareUnion(db, bse, stocks, values.compare, 'nse', compareDay)) !== 0) code = 1;
      }
      await dedupe(db);
      return code;
    }
    if (group === 'nse' && cmd === 'list') return await nseList(db, await wl.list(), values);
    if (group === 'dedupe') return (await dedupe(db)) ? 0 : 1;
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
      const ids = values.ids?.split(',').map(Number);
      if (ids?.some((n) => !(Number.isInteger(n) && n > 0))) throw new WatchlistError('--ids: comma-separated document ids');
      if (values['include-other'] && !ids) throw new WatchlistError('--include-other needs --ids');
      return exit(await stage.fetch(first, values['include-linked'], ids, values['include-other']));
    }
    if (group === 'run' && cmd === 'xbrl-fetch' && values.stocks) return await xbrlQuarter(db, values, over);
    if (group === 'run' && cmd === 'xbrl-fetch') return exit(await stage.xbrl());
    if (group === 'run' && cmd === 'extract') return exit(await stage.extract());
    // D122 (7): failed extractions (no extraction row) go through extract again, tolerant parse included; extraction only, no analysis
    if (group === 'extract' && values['retry-failed']) return exit(await stage.extract(true));
    if (group === 'run' && cmd === 'links') return exit(await stage.links());
    if (group === 'run' && cmd === 'ocr') return exit(await stage.ocr({ ids: values.ids?.split(',').map((i) => positiveInt(i, '--ids', 0)) }));
    if (group === 'run' && cmd === 'analyse' && values.batch && values.collect) throw new WatchlistError('run analyse: --batch or --collect, not both');
    if (group === 'run' && cmd === 'analyse' && (values.batch || values.collect)) {
      const ids = values.ids?.split(',').map((i) => positiveInt(i, '--ids', 0));
      const capInr = values['budget-inr'] === undefined ? undefined : Number(values['budget-inr']);
      if (capInr !== undefined && !(capInr > 0)) throw new WatchlistError('--budget-inr <N>: a positive number of ₹ (incl GST)');
      return exit(await stage.analyseBatch(values.backfill === true, values.collect ? 'collect' : 'batch', { ids, dryRun: values['dry-run'] === true, capInr }));
    }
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
      if (cmd === 'prices') return exit(await stage.prices(values.date));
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
      case 'import': {
        if (!arg) break;
        const rows = parseAnalystCsv(readFileSync(arg, 'utf8'));
        if (values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new WatchlistError('--date must be YYYY-MM-DD');
        const asOf = values.date ? new Date(`${values.date}T12:00:00+05:30`) : new Date();
        const bse = new BseSource(); // www.bseindia.com only (D19), no api calls
        const v = await verifyWithLookback(rows, (at) => bse.fetchMaster(at), asOf);
        const byDay = new Map<string, number>();
        for (const d of Object.values(v.verifiedOn)) byDay.set(d, (byDay.get(d) ?? 0) + 1);
        console.error(`BSE bhavcopy: ${rows.length} rows, ${v.verified.length} ISINs confirmed (${[...byDay].map(([d, n]) => `${d}: ${n}`).join(', ')})`);
        for (const [code, d] of Object.entries(v.verifiedOn)) if (d !== [...byDay.keys()][0]) console.error(`  ${code} verified on ${d} (not traded on later days)`);
        mkdirSync('data', { recursive: true });
        writeFileSync(NAME_WARNINGS, v.nameWarnings.map((w) => `${w.bseCode}	${w.csvName}	${w.bseName}
`).join(''));
        console.error(`${v.nameWarnings.length} name warnings (names only, ISINs match) → ${NAME_WARNINGS}`);
        if (v.mismatches.length || v.noIsin.length) {
          for (const m of v.mismatches) console.error(`  ISIN mismatch ${m.bseCode}: CSV ${m.csvIsin}, BSE ${m.bseIsin}`);
          for (const c of v.noIsin) console.error(`  no ISIN on BSE for ${c}`);
          throw new WatchlistError(`${v.mismatches.length} ISIN mismatches, ${v.noIsin.length} codes without ISIN; nothing loaded (D19)`);
        }
        const { added, unchanged } = await wl.load(rows);
        console.error(`watchlist: ${added} added, ${unchanged} unchanged; ${rows.filter((r) => !r.nseSymbol).length} BSE-only (no NSE symbol)`);
        return 0;
      }
      case 'sectors': {
        if (!arg) break;
        const n = await wl.setSectors(parseAnalystCsv(readFileSync(arg, 'utf8')));
        console.error(`sectors: ${n.updated} updated, ${n.unchanged} unchanged, ${n.missing} not stored`);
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

/** B-31: BSE's market-wide discover (D35: the cross-check behind NSE), printing `api.bseindia.com requests: N`. */
/**
 * `--max-api N` caps every api.bseindia.com request of the run (market pages + the --compare per-stock lists, retries
 * included); the market list then gets at most N − reserve pages, so one request per compared stock stays free.
 */
interface MarketCaps {
  maxApi?: number;
  reserve?: number;
}

async function discoverMarket(db: Db, stocks: StockRow[], since: string | undefined, save?: string, over: Partial<PoliteClientOptions> = {}, caps: MarketCaps = {}) {
  const cfg = loadSourcesConfig().bse;
  const http = bseClient(cfg, { marketList: true }, { ...over, ...(caps.maxApi !== undefined && { maxRequests: { [API_HOST]: caps.maxApi } }) });
  const bse = new BseSource(http);
  const startedAt = new Date();
  const maxPages = caps.maxApi === undefined ? cfg.market_list_max_requests : Math.min(cfg.market_list_max_requests, caps.maxApi - (caps.reserve ?? 0));
  if (maxPages < 1) throw new WatchlistError(`--max-api ${caps.maxApi} leaves no market page after ${caps.reserve} compare lists`);
  const r = await runMarketDiscover({
    source: bse, stocks, repo: new PrismaDiscoverRepo(db), now: startedAt, since,
    maxPages, overlapMs: cfg.market_list_overlap_min * 60_000,
  });
  console.error(
    `discover bse: job_run ${r.jobRunId} ok=${r.ok} stocks=${stocks.length} pages=${r.pages} rows_all_scrips=${r.rowsSeen} ` +
      `listed=${r.nIn} inserted=${r.nOut} reclassified=${r.reclassified}${r.error ? ` note=${r.error}` : ''}`,
  );
  for (const p of r.plan) {
    const d = r.days.find((x) => x.day === p.day);
    const from = p.stopAt ? `from mark ${p.stopAt.at.toISOString()} ${p.stopAt.id}` : 'full day';
    console.error(`  ${p.day}: ${from}; ${d ? `pages=${d.pages} rowcnt=${d.rowCount} complete=${d.complete}${d.empty ? ' (BSE sent {})' : ''}` : 'not asked (budget)'}`);
  }
  const apiMarket = http.requests(API_HOST);
  console.log(`api.bseindia.com requests: ${apiMarket}`);
  if (save) {
    writeFileSync(save, JSON.stringify(r.raw)); // the rows already fetched, all scrips, HEADLINE included; 0 extra requests
    console.error(`  saved ${r.raw.length} raw BSE rows -> ${save}`);
  }
  return { ok: r.ok, bse, http, startedAt, apiMarket };
}

/**
 * `--compare SYM,..`: the per-stock BSE listing of those stocks (read-only, counted apart) vs the stored documents, from the
 * oldest marked day of `marksOf` to the run's start. D35: with marksOf 'nse' a filing also counts when a stored NSE doc covers it.
 */
async function compareUnion(db: Db, run: Awaited<ReturnType<typeof discoverMarket>>, stocks: StockRow[], compare: string, marksOf: 'bse' | 'nse', day?: string): Promise<number> {
  const { bse, http, startedAt } = run;
  const days = (await new PrismaDiscoverRepo(db).marks(marksOf, '00000000')).map((m) => m.day).sort();
  // --compare-day: that IST day only (B-31 "for that day"), else from the oldest marked day to the run's start
  const floor = istDayStart(day ? day.replaceAll('-', '') : (days[0] ?? istDay(startedAt)));
  const until = day ? new Date(Math.min(startedAt.getTime(), floor.getTime() + 86_400_000 - 1)) : startedAt;
  let missedTotal = 0;
  console.log(`window ${floor.toISOString()} .. ${until.toISOString()} (${day ? `--compare-day ${day}` : `from ${marksOf} marks`})`);
  console.log('| stock | per-stock BSE | via BSE | via NSE | missed |\n|---|---|---|---|---|');
  for (const sym of compare.split(',').map((x) => x.trim().toUpperCase())) {
    const stock = stocks.find((s) => s.nseSymbol === sym);
    if (!stock) throw new WatchlistError(`--compare: ${sym} is not on the watchlist`);
    // Filings that arrived after this run started cannot be stored yet; they are not counted as missed.
    let per;
    try {
      per = (await bse.listFilings(stock, floor, until)).filter((x) => x.filedAt >= floor && x.filedAt <= until);
    } catch (err) {
      if (!(err instanceof RequestCapError)) throw err;
      console.log(`| ${sym} | not compared (${err.message}) | | | |`);
      missedTotal += 1; // not proven, so the run does not pass
      continue;
    }
    const stored = await db.document.findMany({ where: { stockId: stock.id, filedAt: { gte: new Date(floor.getTime() - 3600_000), lte: until } }, select: { source: true, sourceId: true, filedAt: true } });
    const mine = new Set(stored.filter((x) => x.source === 'bse').map((x) => x.sourceId));
    const nse = marksOf === 'nse' ? stored.filter((x) => x.source === 'nse').map((x) => x.filedAt) : [];
    const u = unionCoverage(per, mine, nse);
    missedTotal += u.missed.length;
    console.log(`| ${sym} | ${per.length} | ${u.viaBse} | ${u.viaNse} | ${u.missed.length}${u.missed.length ? ` (${u.missed.map((x) => `${x.sourceId} ${x.title}`).join('; ')})` : ''} |`);
  }
  console.log(`api.bseindia.com requests (per-stock sample, counted apart): ${http.requests(API_HOST) - run.apiMarket}`);
  return missedTotal === 0 ? 0 : 1;
}

/**
 * B-17 `ce serve`: node-cron enqueues, pg-boss workers run each job through runJob (exchange jobs under the run lock, D36).
 * Runs until SIGINT/SIGTERM; then the crons stop and pg-boss lets the running job finish.
 */
async function serve(db: Db, stages: JobStages): Promise<number> {
  const queue = new PgBossQueue(process.env.DATABASE_URL!);
  await queue.start();
  const lockRepo = new PrismaLockRepo(db);
  await queue.work((name, data) => runJob(name, data, { stages, lockRepo, queue }));
  const scheduler = startScheduler({ cron, queue });
  console.error(`serve: ${TIMEZONE}: ${SCHEDULE.map((x) => `${x.job} '${x.cron}'`).join(', ')}; digest after bhavcopy. Ctrl+C stops.`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  console.error('serve: stopping (a running job finishes first)');
  await scheduler.stop();
  await queue.stop();
  return 0;
}

/** Commands that send exchange requests run one at a time (run lock, D36); a second instance stops with one line. */
async function locked(argv: string[]): Promise<number> {
  const job = exchangeJob(parseArgs({ args: argv, allowPositionals: true, strict: false, options: OPTIONS }).positionals);
  if (!job) return main(argv);
  const db = createDb();
  try {
    const lock = await acquireRunLock({ repo: new PrismaLockRepo(db), job });
    if (lock.cleared) console.error(staleNote(lock.cleared));
    try {
      return await main(argv);
    } finally {
      await lock.release();
    }
  } catch (err) {
    const stop = stopMessage(err);
    if (stop) {
      console.error(stop);
      return 1;
    }
    throw err;
  } finally {
    await db.$disconnect();
  }
}

try {
  applyDbOption(process.argv.slice(2));
  process.exitCode = await locked(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof Error && err.message.startsWith('--db:'))) throw err;
  console.error(err.message);
  process.exitCode = 2;
}

/** B-19 probe: what NSE's all-company announcement list returns for one day (≤ 3 API requests + 1 warm-up; --max-nse caps it). */
async function nseProbe(date: string | undefined, values: { 'no-cooldown'?: boolean; 'max-nse'?: string }): Promise<number> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) {
    console.error('--date YYYY-MM-DD is required');
    return 2;
  }
  const maxNse = values['max-nse'] === undefined ? undefined : Number(values['max-nse']);
  if (maxNse !== undefined && !(Number.isInteger(maxNse) && maxNse > 0)) {
    console.error('--max-nse must be a positive integer');
    return 2;
  }
  const day = date!.replaceAll('-', '');
  const prev = istDay(new Date(istDayStart(day).getTime() - 12 * 3600_000));
  const http = nseClient(undefined, probeOverrides({ noCooldown: values['no-cooldown'] === true, maxNse }));
  return runNseProbe({ nse: new NseSource(http, undefined, { session: nseSession() }), http, day, prev });
}

/** B-19: NSE's all-company list, one request per IST day, with its own D32 marks (source='nse'). */
async function discoverNse(db: Db, stocks: StockRow[], since: string | undefined, over: Partial<PoliteClientOptions> = {}): Promise<boolean> {
  const cfg = loadSourcesConfig().nse;
  if (!cfg?.enabled) throw new WatchlistError('NSE is off in config/sources.yaml');
  const http = nseClient(cfg, over);
  const session = nseSession();
  const before = session.load()?.expiresAt;
  const nse = new NseSource(http, undefined, { session });
  const r = await runMarketDiscover({ source: nse, stocks, repo: new PrismaDiscoverRepo(db), now: new Date(), since, maxPages: cfg.market_list_max_requests, overlapMs: 0 });
  console.error(
    `discover nse: job_run ${r.jobRunId} ok=${r.ok} stocks=${stocks.length} requests=${r.pages} rows_all_companies=${r.rowsSeen} ` +
      `listed=${r.nIn} inserted=${r.nOut} reclassified=${r.reclassified}${r.error ? ` note=${r.error}` : ''}`,
  );
  for (const d of r.days) console.error(`  ${d.day}: rows=${d.rowCount} complete=${d.complete}`);
  console.log(`${NSE_HOSTS.map((h) => `${h} requests: ${http.requests(h)}`).join('; ')}; session ${nse.sessionReused() ? 'reused' : 'warmed up'}`);
  // D54 live check: expiry times only, never the cookie values
  const iso = (t: number | undefined) => (t === undefined ? 'none' : new Date(t).toISOString());
  console.log(`nse session expiry: stored before run ${iso(before)}; after run ${iso(session.load()?.expiresAt)}`);
  return r.ok;
}

/** B-19: NSE per-stock listing of the watchlist (one request per stock), or the rows saved by an earlier run (`--from`). */
async function nseList(db: Db, stocks: StockRow[], v: { since?: string; until?: string; save?: string; from?: string }): Promise<number> {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(v.since ?? '') || (v.until !== undefined && !day.test(v.until))) throw new WatchlistError('--since YYYY-MM-DD is required (--until optional)');
  const since = new Date(`${v.since}T00:00:00+05:30`);
  const until = v.until ? new Date(`${v.until}T23:59:59+05:30`) : new Date();
  const saved: Record<string, NseRow[]> = v.from ? (JSON.parse(readFileSync(v.from, 'utf8')) as Record<string, NseRow[]>) : {};
  const http = nseClient();
  const nse = new NseSource(http, undefined, { session: nseSession() });
  let refused: Error | undefined;
  const source: FilingSource = {
    name: 'nse',
    listFilings: async (stock) => {
      if (refused) throw new Error('not asked: NSE refused the honest User-Agent');
      let rows: NseRow[];
      try {
        rows = v.from ? (saved[stock.nseSymbol] ?? []) : await nse.announcements(stock.nseSymbol, istDay(since), istDay(until));
      } catch (err) {
        if (err instanceof NseRefusedError) refused = err;
        throw err;
      }
      saved[stock.nseSymbol] = rows;
      const refs = rows.flatMap((r) => nse.toRef(r, stock.id, since) ?? []).filter((r) => r.filedAt <= until);
      const types = refs.filter((r) => r.docType !== 'OTHER').map((r) => r.docType[0]).join('');
      console.error(`  ${stock.nseSymbol}: ${rows.length} rows, ${refs.length} with attachment, non-OTHER ${types.length} (${types})`);
      return refs;
    },
    download: (ref) => nse.download(ref),
  };
  const r = await runDiscover({ source, stocks, repo: new PrismaDiscoverRepo(db), since });
  if (v.save && !v.from) writeFileSync(v.save, JSON.stringify(saved));
  console.error(`nse list: job_run ${r.jobRunId} ok=${r.ok} stocks=${stocks.length} listed=${r.nIn} inserted=${r.nOut} reclassified=${r.reclassified}${r.error ? ` error=${r.error}` : ''}`);
  console.log(NSE_HOSTS.map((h) => `${h} requests: ${http.requests(h)}`).join('; '));
  if (refused) {
    console.error(`STOP: ${refused.message}`);
    return 1;
  }
  return (await dedupe(db)) && r.ok ? 0 : 1;
}

/** B-19: link copies of one filing, then count duplicates in the analysis set (planned) and in stored analyses. */
async function dedupe(db: Db): Promise<boolean> {
  const repo = new PrismaDedupeRepo(db);
  const r = await runDedupe({ repo });
  const docs = await repo.listForDedupe();
  const real = docs.filter((d) => d.docType !== 'OTHER');
  const by = (src: string) => real.filter((d) => d.source === src);
  const plan = toAnalyse(docs);
  const planned = duplicateAnalyses(docs, plan.map((d) => ({ documentId: d.id, docSha256: d.sha256! })));
  const unfetched = real.filter((d) => d.dupOfId === null && d.status === 'discovered').length;
  const stored = await db.analysis.findMany({ select: { documentId: true, docSha256: true, promptId: true, promptVersion: true, scope: true } });
  const byPrompt = Map.groupBy(stored, (a) => `${a.promptId}|${a.promptVersion}|${a.scope}`);
  const storedPairs = [...byPrompt.values()].flatMap((rows) => duplicateAnalyses(docs, rows));
  // D91: same-text pairs analysed before the text link existed are listed, not failed (the rows and their cost are history)
  const storedDups = storedPairs.filter((p) => p.reason !== 'text').length;
  const storedText = storedPairs.length - storedDups;
  console.error(`dedupe: job_run ${r.jobRunId} ok=${r.ok} changed=${r.nOut} linked=${r.linked} (sha256 ${r.bySha}, near ${r.near}, text ${r.byText}) cleared=${r.cleared}${r.error ? ` error=${r.error}` : ''}`);
  console.log(
    `documents non-OTHER: bse=${by('bse').length} nse=${by('nse').length}; not linked and not fetched yet: ${unfetched}\n` +
      `analysis set: ${plan.length} (bse ${plan.filter((d) => d.source === 'bse').length}, nse ${plan.filter((d) => d.source === 'nse').length}); ` +
      `duplicate analyses in it: ${planned.length}; stored analyses: ${stored.length}, duplicates: ${storedDups}` +
      (storedText ? ` (+${storedText} of one text under two PDFs, analysed before D91)` : ''),
  );
  for (const p of planned.slice(0, 10)) console.log(`  duplicate: #${p.a} #${p.b} (${p.reason})`);
  return r.ok && planned.length === 0 && storedDups === 0;
}

/** B-27 check: `ce run xbrl-fetch --stocks --quarter --max-requests`, one quarter's XBRL for named stocks under a hard BSE cap. */
function positiveInt(v: string | undefined, flag: string, dflt: number): number {
  const n = v === undefined ? dflt : Number(v);
  if (!(Number.isInteger(n) && n > 0)) throw new WatchlistError(`${flag} must be a positive integer`);
  return n;
}

/** `ce xbrl probe`: raw latest results XBRL of the named stocks, saved as parser fixtures (no parse, no DB write). */
async function xbrlProbe(db: Db, v: { stocks?: string; 'max-api'?: string; 'max-www'?: string; out?: string }, over: Partial<PoliteClientOptions>): Promise<number> {
  const symbols = v.stocks?.split(',') ?? [];
  if (!symbols.length) throw new WatchlistError('--stocks SYM,.. is required');
  const rows = await db.stock.findMany({ where: { nseSymbol: { in: symbols } }, select: { nseSymbol: true, bseCode: true } });
  const missing = symbols.filter((sym) => !rows.some((r) => r.nseSymbol === sym && r.bseCode));
  if (missing.length) throw new WatchlistError(`not on the watchlist (or no BSE code): ${missing.join(', ')}`);
  const maxRequests = { [API_HOST]: positiveInt(v['max-api'], '--max-api', symbols.length), [WWW_HOST]: positiveInt(v['max-www'], '--max-www', symbols.length) };
  const http = bseClient(undefined, {}, { ...over, maxRequests });
  const bse = new BseSource(http);
  const out = v.out ?? 'test/fixtures/xbrl/bfsi';
  const dir = process.env.BACKFILL_DIR || 'data/backfill';
  try {
    const r = await probeXbrl({
      stocks: symbols.map((sym) => ({ name: sym, bseCode: rows.find((x) => x.nseSymbol === sym)!.bseCode! })),
      list: (code) => bse.listResultsXbrl(code),
      get: async (url) => new TextDecoder().decode(await http.get(url, { Accept: url.endsWith('.html') ? 'text/html' : 'application/xml' })),
      lists: new FileListCache(join(dir, 'lists', istDate(new Date()).replaceAll('-', ''))),
      save: (file, text) => {
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, file), text);
      },
    });
    for (const o of r) console.log(`  ${o.name}: ${o.status}${o.periodEnd ? ` ${o.periodEnd}` : ''}${o.file ? ` -> ${join(out, o.file)}` : ''}${o.note ? ` (${o.note})` : ''}`);
    return r.every((o) => o.status === 'saved') ? 0 : 1;
  } finally {
    console.log([WWW_HOST, API_HOST].map((host) => `${host} requests: ${http.requests(host)}`).join('; '));
  }
}

/** Plan math for `ce backfill-history` (printed by a dry run and before a real one): requests by host, time, runs. */
function printHistoryPlan(plan: HistoryPlan, stocks: number, caps: { maxApi: number; maxWww: number }, nseFile: string | null) {
  const api = plan.apiRequests;
  const www = plan.wwwRequests;
  const extra = plan.wwwStandaloneMax;
  const h = (seconds: number) => (seconds / 3600).toFixed(2);
  console.log(`backfill-history plan: ${plan.quarters} quarters (window ${plan.window.at(-1)} … ${plan.window[0]}); stocks ${stocks}: complete ${plan.complete.length}, no BSE code ${plan.noBseCode.length}, to fetch ${plan.items.length}`);
  console.log(`  ${API_HOST} list requests: ${api} (1 per stock to fetch; ${plan.items.length - api} listed earlier today)`);
  console.log(`  ${WWW_HOST} XBRL files: ${www} (+ at most ${extra} lenders' standalone files, D58)`);
  console.log(`  ${NSE_ARCHIVES_HOST} XBRL files (pre-Integrated quarters, D82): ${plan.nseRequests} (+ at most as many standalone files)${nseFile ? ` from ${nseFile}` : '; no saved NSE results list'}`);
  console.log(`  time at 0.2 req/s: ${h((api + www) / 0.2)} h (${h((api + www + extra) / 0.2)} h with every standalone file); at the configured pacing (api 5 s, www and source 2 s): ≥ ${h(Math.max(api * 5, (api + www) * 2))} h`);
  console.log(`  with --max-api ${caps.maxApi} --max-www ${caps.maxWww}: ≥ ${Math.max(Math.ceil(api / caps.maxApi), Math.ceil((www + extra) / caps.maxWww))} run(s)`);
}

/** B-20 (D74): the pilot stocks' last N quarters of results XBRL (BSE only, D57), capped per host, resumable. */
async function backfillHistory(
  db: Db,
  v: { quarters?: string; stocks?: string; 'max-api'?: string; 'max-www'?: string; 'max-nse'?: string; 'nse-results'?: string; 'dry-run'?: boolean; groups?: string },
  over: Partial<PoliteClientOptions>,
): Promise<number> {
  const quarters = positiveInt(v.quarters, '--quarters', 8);
  const maxApi = positiveInt(v['max-api'], '--max-api', 10); // D35's cap; BSE blocked after ~12–14 api calls
  const maxWww = positiveInt(v['max-www'], '--max-www', 100);
  const maxNse = positiveInt(v['max-nse'], '--max-nse', 60);
  // D82: pre-Integrated quarters (to Dec 2024) from NSE's saved results list; no list request is sent for it
  const nseFile = v['nse-results'] ?? 'data/b07c/nse-results-list-20261025.json';
  const nseList = existsSync(nseFile) ? parseNseFinancialResults(JSON.parse(readFileSync(nseFile, 'utf8'))) : null;
  if (v['nse-results'] && !nseList) throw new WatchlistError(`--nse-results ${nseFile}: not a saved NSE results list`);
  const symbols = v.stocks?.split(',');
  const rows = await db.stock.findMany({ where: { active: true, ...(symbols && { nseSymbol: { in: symbols } }) }, orderBy: { id: 'asc' }, select: { id: true, nseSymbol: true, bseCode: true, sector: true } });
  const missing = symbols?.filter((sym) => !rows.some((r) => r.nseSymbol === sym)) ?? [];
  if (missing.length) throw new WatchlistError(`not on the watchlist: ${missing.join(', ')}`);
  const stocks = rows.map((r) => ({ stockId: r.id, name: r.nseSymbol ?? r.bseCode ?? `stock ${r.id}`, bseCode: r.bseCode, sector: r.sector }));
  const now = new Date();
  const dir = process.env.BACKFILL_DIR || 'data/backfill';
  const lists = new FileListCache(join(dir, 'lists', istDate(now).replaceAll('-', '')));
  const skips = new FileSkipLedger(join(dir, 'skips.json'));
  const bseHttp = bseClient(undefined, {}, over);
  const nseHttp = nseList ? nseClient(undefined, over) : null;
  const nseSrc = nseHttp ? new NseSource(nseHttp, undefined, { session: nseSession() }) : null;
  const nse = nseList && nseSrc ? { list: nseList, download: (url: string) => nseSrc.downloadXbrl(url) } : undefined;
  const saveSkipped = (name: string, text: string) => {
    mkdirSync(join(dir, 'skipped'), { recursive: true });
    writeFileSync(join(dir, 'skipped', name), text);
  };
  const opts = { repo: new PrismaHistoryRepo(db), metrics: new PrismaMetricRepo(db), bse: new BseSource(bseHttp), stocks, quarters, now, lists, skips, maxApi, maxWww, maxNse, nse, saveSkipped };
  try {
    if (v['dry-run']) {
      const { plan } = await runHistoryBackfill({ ...opts, dryRun: true });
      printHistoryPlan(plan, stocks.length, { maxApi, maxWww }, nseList ? nseFile : null);
      if (v.groups !== undefined) {
        const groups = splitPlan(plan, positiveInt(v.groups, '--groups', 5));
        groups.forEach((g, i) => console.log(`  group ${i + 1}: api ${g.api}, www ${g.www} (+ at most ${g.standaloneMax} standalone) --stocks ${g.items.map((x) => x.stock.name).join(',')}`));
      }
      return 0;
    }
    const r = await runHistoryBackfill(opts);
    printHistoryPlan(r.plan, stocks.length, { maxApi, maxWww }, nseList ? nseFile : null);
    const n = (st: string) => r.outcomes.filter((o) => o.status === st).length;
    console.error(`backfill-history: job_run ${r.jobRunId} ok=${r.ok} stocks_to_fetch=${r.nIn} ingested=${r.nOut} skipped=${n('skipped')} not_listed=${n('not_listed')} capped=${n('capped')} failed=${n('failed')} metric_rows=${r.rows}`);
    for (const o of r.outcomes.filter((x) => x.status !== 'ingested')) console.error(`  ${o.name} ${o.periodEnd}: ${o.status}${o.note ? ` (${o.note})` : ''}`);
    console.log(`stocks with >= ${quarters} xbrl quarters: ${r.covered}/${stocks.length}`);
    return r.ok ? 0 : 1;
  } finally {
    const nseCount = nseHttp ? `; ${NSE_HOSTS.map((h) => `${h} requests: ${nseHttp.requests(h)}`).join('; ')}` : '';
    console.log([WWW_HOST, API_HOST].map((host) => `${host} requests: ${bseHttp.requests(host)}`).join('; ') + nseCount);
  }
}

async function xbrlQuarter(db: Db, v: { stocks?: string; quarter?: string; 'max-requests'?: string }, over: Partial<PoliteClientOptions>): Promise<number> {
  const max = Number(v['max-requests']);
  if (!v.quarter || !/^\d{4}-(03-31|06-30|09-30|12-31)$/.test(v.quarter)) throw new WatchlistError('--quarter <YYYY-MM-DD>: a quarter end');
  if (!(Number.isInteger(max) && max > 0)) throw new WatchlistError('--max-requests <N> is required');
  const symbols = v.stocks!.split(',');
  const rows = await db.stock.findMany({ where: { nseSymbol: { in: symbols } }, select: { id: true, nseSymbol: true, bseCode: true, sector: true } });
  const missing = symbols.filter((sym) => !rows.some((r) => r.nseSymbol === sym));
  if (missing.length) throw new WatchlistError(`not on the watchlist: ${missing.join(', ')}`);
  const stocks = symbols.map((sym) => rows.find((r) => r.nseSymbol === sym)!).map((r) => ({ stockId: r.id, nseSymbol: r.nseSymbol, bseCode: r.bseCode, sector: r.sector }));
  const bseHttp = bseClient(undefined, {}, over);
  try {
    const r = await fetchQuarterXbrl({ repo: new PrismaXbrlFetchRepo(db), metrics: new PrismaMetricRepo(db), bse: new BseSource(bseHttp), stocks, periodEnd: v.quarter, maxRequests: max });
    for (const o of r.outcomes) console.log(`  ${o.name} ${v.quarter}: ${o.status}${o.rows ? `, ${o.rows} rows` : ''}${o.note ? ` (${o.note})` : ''}`);
    return r.outcomes.some((o) => o.status === 'failed') ? 1 : 0;
  } finally {
    console.log(['www.bseindia.com', 'api.bseindia.com'].map((h) => `${h} requests: ${bseHttp.requests(h)}`).join('; '));
  }
}

/**
 * B-15: scenario_writer for `symbols` (each with its stored signals in the 7-day window), cached by signal set. Prints the
 * worst case first; nothing is sent over `capInr` (default budget_inr_daily) or on a dry run. Billing errors propagate (stop).
 */
async function scenarios(
  db: Db,
  signals: SignalRow[],
  now: Date,
  o: { symbols: string[]; cardThreshold: number; spend: SpendRepo; capInr?: number; dryRun?: boolean },
): Promise<{ report: ScenarioRunReport | null; bySymbol: Map<string, ScenarioOutput> }> {
  const prompt = loadPromptRegistry().digest.find((p) => p.id === 'scenario_writer');
  if (!prompt) {
    console.error('scenarios: no valid prompts/core/scenario_writer.yaml; cards say "not generated"');
    return { report: null, bySymbol: new Map() };
  }
  const settings = loadLlmSettings();
  const capInr = o.capInr ?? settings.budget_inr_daily;
  const targets = scenarioTargets(signals, now, { cardThreshold: o.cardThreshold, symbols: o.symbols });
  const llm = new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: capInr }, spend: o.spend });
  const report = await runScenarios({ targets, llm, prompt, repo: new PrismaScenarioRepo(db), settings, capInr, dryRun: o.dryRun });
  const bySymbol = new Map(report.results.filter((r) => r.output).map((r) => [r.symbol, r.output!]));
  const n = (k: string) => report.results.filter((r) => r.kind === k).length;
  console.error(`scenarios: ${prompt.id}@${prompt.version} ${targets.length} stock(s): new ${n('new')}, cached ${n('cached')}, failed ${n('failed')}, not run ${n('not_run')}; worst case ${money(report.reserveInr)}; llm calls ${report.calls}; spent ${money(report.costInr)}`);
  for (const r of report.results.filter((x) => x.error)) console.error(`  ${r.symbol}: FAILED ${r.error}`);
  if (report.stopped) console.error(`scenarios: STOPPED: ${report.stopped}`);
  return { report, bySymbol };
}

/** B-15 `ce scenarios`: the scenario block on its own (sample runs, re-proofs); writes no signal or digest rows. */
async function scenariosCmd(db: Db, v: { date?: string; stocks?: string; 'budget-inr'?: string; 'dry-run'?: boolean; out?: string }): Promise<number> {
  if (v.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(v.date)) throw new WatchlistError('--date must be YYYY-MM-DD');
  const cap = v['budget-inr'] === undefined ? undefined : Number(v['budget-inr']);
  if (cap !== undefined && !(cap > 0)) throw new WatchlistError('--budget-inr must be a positive number');
  const forDate = v.date ?? istDate(new Date());
  const now = v.date ? new Date(`${forDate}T23:59:00+05:30`) : new Date();
  const ds = loadDigestSettings();
  const { signals } = await loadDigestData(db, { forDate, now, capInr: loadLlmSettings().budget_inr_daily, skippedPrompts: [], staleDays: ds.staleDays, ...promptDocInfo(loadPromptRegistry().prompts) });
  const named = v.stocks?.split(',').map((x) => x.trim()).filter(Boolean);
  for (const m of (named ?? []).filter((s) => !signals.some((x) => x.stock.symbol === s))) console.error(`  ${m}: no stored signal in the 7-day window before ${now.toISOString()}`);
  const symbols = named ?? scenarioTargets(signals, now, { cardThreshold: ds.cardThreshold }).map((t) => t.stock.symbol);
  const { report } = await scenarios(db, signals, now, { symbols, cardThreshold: ds.cardThreshold, spend: new RunSpendRepo(new PrismaSpendRepo(db)), capInr: cap, dryRun: v['dry-run'] });
  if (!report) return 1;
  console.log(`worst-case reservation: ${money(report.reserveInr)} for ${report.results.length} stock(s); cap ₹${cap ?? loadLlmSettings().budget_inr_daily} (this run)`);
  if (v['dry-run']) return 0;
  const valid = report.results.filter((r) => r.output);
  const hits = valid.flatMap((r) => [...r.output!.bull, ...r.output!.base, ...r.output!.bear].map((l) => l.text).concat(r.output!.what_to_check)).flatMap(priceTargetHits);
  console.log(`schema-valid: ${valid.length}/${report.results.length}; D9 regex hits: ${hits.length}; llm calls: ${report.calls}; spent ${money(report.costInr)} (this run)`);
  const out = v.out ?? `data/scenarios/${forDate}.md`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderScenariosMarkdown(valid.map((r) => ({ symbol: r.symbol, output: r.output! })), `# scenario_writer, ${forDate} (ce scenarios, ${new Date().toISOString()})`));
  console.log(`scenarios -> ${out}`);
  return report.stopped || valid.length < report.results.length ? 1 : 0;
}


/** B-25 `ce eval --model X`: scores the labelled filings; prints recall, precision, evidence match, metrics and new ₹. */
async function evalCmd(db: Db, blobs: LocalBlobStore, v: { model?: string; 'dry-run'?: boolean; 'skip-rules'?: string; dir?: string }): Promise<number> {
  const dir = v.dir ?? EVAL_DIR;
  if (!existsSync(dir)) throw new WatchlistError(`${dir}: no eval labels (run ce eval draft first)`);
  const { labels, errors } = loadEvalLabels(dir);
  for (const e of errors) console.error(`  invalid label: ${e}`);
  const settings = loadLlmSettings();
  const model = v.model ?? settings.models.analysis;
  // --model runs every core prompt on that model; the cache key carries it, so another model's analyses are not reused
  const evalSettings = { ...settings, models: { analysis: model, triage: model } };
  const dryRun = v['dry-run'] === true;
  const llm = new AnthropicLLMClient({
    settings: evalSettings, spend: new PrismaSpendRepo(db),
    ...(dryRun && { create: () => Promise.reject(new Error('dry run: no call')) }),
  });
  const r = await runEval({ labels: labels.map((l) => l.label), repo: new PrismaEvalRepo(db, blobs), llm, prompts: loadPromptRegistry().prompts, analyses: new PrismaAnalysisRepo(db), settings: evalSettings, dryRun, skipRules: new Set((v['skip-rules'] ?? '').split(',').map((x) => x.trim()).filter(Boolean)) });
  const labelled = r.labels - r.unlabelled;
  console.log(`eval: model ${model}; ${labels.length} file(s) in ${dir}: ${labelled} labelled, ${r.unlabelled} not labelled yet, ${errors.length} invalid`);
  for (const m of r.missing) console.log(`  missing: ${m}`);
  for (const f of r.failed) console.log(`  failed: ${f}`);
  for (const d of r.deferred) console.log(`  not run (budget): ${d}`);
  console.log(`scored ${r.scored}/${labelled} labelled filings`);
  console.log(`signal recall ${pct(r.recall)} (${r.matched}/${r.expected}); precision ${pct(r.precision)} (${r.matched}/${r.predicted}); evidence-match ${pct(r.evidenceMatch)} (${r.evidenceOk}/${r.predicted}); table row / numbers dropped before scoring (D101 R1): ${r.tableRows}`);
  console.log('per signal type (expected / predicted / matched / quote found):');
  for (const [type, t] of Object.entries(r.perType).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${type.padEnd(22)} ${t.expected} / ${t.predicted} / ${t.matched} / ${t.evidenceOk}  recall ${t.expected ? pct(t.matched / t.expected) : '—'}, precision ${t.predicted ? pct(t.matched / t.predicted) : '—'}`);
  }
  if (v['skip-rules']) console.log(`label rules off (D118): ${v['skip-rules']}`);
  for (const [code, h] of Object.entries(r.ruleHits).sort(([a], [b]) => a.localeCompare(b))) console.log(`  rule ${code} removed ${h.true + h.false}: labelled true ${h.true}, false ${h.false}`);
  for (const [type, n] of Object.entries(r.softCapped).sort(([a], [b]) => a.localeCompare(b))) console.log(`  D121 soft-capped ${type}: ${n} of ${r.perType[type]?.predicted ?? 0} predicted`);
  console.log(`metrics within 0.5 % of stored XBRL: ${r.metricsOk}/${r.metricsExpected}`);
  console.log(`new spend ${money(r.newInr)}; llm calls ${r.calls}; analyses cached ${r.cached}${dryRun ? `; to call ${r.toCall}, worst case ${money(r.worstCaseInr)} (dry run, nothing sent)` : ''}`);
  return r.failed.length || errors.length ? 1 : 0;
}

/** B-25 `ce eval draft`: label drafts from the stored filings (DB only); a labelled file is never overwritten. */
async function evalDraft(db: Db, blobs: LocalBlobStore, v: { n?: string; dir?: string }): Promise<number> {
  const n = positiveInt(v.n, '--n', 30);
  const dir = v.dir ?? EVAL_DIR;
  const repo = new PrismaEvalRepo(db, blobs);
  const pilot = loadTenants().find((t) => t.id === 'analyst-bfsi-01');
  if (!pilot) throw new WatchlistError('no tenant analyst-bfsi-01 in config/tenants.yaml (its watchlist is the top-50)');
  const top50 = new Set(readWatchlistIsins(pilot.watchlistPath));
  const docs = await repo.list();
  const meta = await repo.meta(docs.map((d) => d.id));
  // one row per sha256 (D21: both copies share the analysis), top-50 stocks only
  const bySha = new Map(docs.filter((d) => top50.has(meta.get(d.id)!.isin)).map((d) => [d.sha256, d] as const));
  const candidates = [...bySha.values()].map((d) => ({ id: d.id, docType: d.docType, stock: d.stock.nseSymbol ?? d.stock.name, doc: d }));
  const picked = pickFilings(candidates, n);
  const settings = loadLlmSettings();
  const prompts = loadPromptRegistry().prompts;
  const analyses = new PrismaAnalysisRepo(db);
  mkdirSync(dir, { recursive: true });
  const rows: { file: string; label: EvalLabel }[] = [];
  let kept = 0;
  let keptProposed = 0;
  for (const p of picked) {
    const d = p.doc;
    const core = prompts.filter((x) => x.appliesTo.includes(d.docType));
    const outs = await Promise.all(core.map((x) => analyses.find({ docSha256: d.sha256, promptId: x.id, promptVersion: x.version, model: settings.models[x.modelTier], scope: 'core' })));
    // proposed only when every core prompt of the type has a cached output; else "not analysed yet"
    const proposed = core.length && outs.every((o) => o) ? outs.flatMap((o) => (o!.output as { qual_signals?: QualSignal[] }).qual_signals ?? []) : null;
    const quarterFile = (q: string) => `${dir}/${p.stock}-${d.docType}-${q}-${d.sha256.slice(0, 8)}.yaml`;
    const label = draftLabel({
      stock: p.stock, sha256: d.sha256, docType: d.docType as EvalLabel['doc_type'], documentId: d.id, url: meta.get(d.id)!.url, filedAt: d.filedAt!,
      proposed, textByPage: await repo.text(d), metrics: await repo.metricsFor(d.stockId, d.filedAt!),
    });
    const file = quarterFile(label.quarter);
    const existing = existsSync(file) ? loadEvalLabels(dir).labels.find((l) => `${dir}/${l.file}` === file) : undefined;
    const merged = mergeDraft(existing?.label, label);
    if (merged === 'keep') {
      kept++;
      rows.push({ file, label: existing!.label });
      continue;
    }
    if (merged.proposed !== label.proposed) keptProposed++;
    writeFileSync(file, `# B-25 eval label draft (ce eval draft, ${new Date().toISOString()}). Copy rows from proposed into expected_signals\n# (fix type / polarity / page / quote as needed), add missed ones, then set labelled_by and labelled_at.\n${stringify(merged)}`);
    rows.push({ file, label: merged });
  }
  mkdirSync(dirname(EVAL_SHEET), { recursive: true });
  writeFileSync(EVAL_SHEET, labelSheet(rows));
  const byType = Map.groupBy(picked, (p) => p.docType);
  console.log(`eval draft: ${picked.length}/${n} filing(s) from ${candidates.length} stored top-50 filings (${[...byType].map(([t, l]) => `${t} ${l.length}`).join(', ')}); ${new Set(picked.map((p) => p.stock)).size} stocks`);
  console.log(`  with proposed signals: ${rows.filter((r) => r.label.proposed).length}; not analysed yet: ${rows.filter((r) => !r.label.proposed).length}; proposed signals: ${rows.reduce((s, r) => s + (r.label.proposed?.length ?? 0), 0)}; already labelled (kept): ${kept}; earlier proposed kept (new one empty): ${keptProposed}`);
  console.log(`  -> ${dir}/ and ${EVAL_SHEET}`);
  return 0;
}

/**
 * `ce backfill --quarters N --dry-run`: the chain to run, NSE first (D35), with requests per stage and the LLM calls and
 * D39 worst case per prompt. Sends nothing. Docs not discovered yet are projected (see planBackfillLlm).
 */
async function backfillDryRun(db: Db, blobs: LocalBlobStore, quarters: number, v: { since?: string; 'bytes-per-page'?: string; 'max-doc-bytes'?: string }): Promise<number> {
  if (v.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(v.since)) throw new WatchlistError('--since must be YYYY-MM-DD');
  const since = v.since ?? istDate(backfillSince(new Date(), quarters));
  const bytesPerPage = positiveInt(v['bytes-per-page'], '--bytes-per-page', 3000);
  const maxDocBytes = positiveInt(v['max-doc-bytes'], '--max-doc-bytes', 140_000); // ce_b27's largest extracted filing: 135,091 bytes (85-page deck)
  const settings = loadLlmSettings();
  const { prompts, digest } = loadPromptRegistry();
  const stocks = await db.stock.count({ where: { active: true } });
  const docs = await db.document.findMany({ where: { filedAt: { gte: new Date(`${since}T00:00:00+05:30`) } }, select: { docType: true, status: true, dupOfId: true, source: true } });
  const stored = Object.fromEntries([...Map.groupBy(docs.filter((d) => d.dupOfId === null), (d) => d.docType)].map(([t, l]) => [t, l.length]));
  const toFetch = docs.filter((d) => d.status === 'discovered' && d.dupOfId === null && !['OTHER', 'CONCALL_AUDIO'].includes(d.docType));
  const analyses = await db.analysis.findMany({ select: { docSha256: true, promptId: true, promptVersion: true } });
  const cached = Object.fromEntries([...Map.groupBy(analyses, (a) => `${a.promptId}@${a.promptVersion}`)].map(([k, l]) => [k, l.length]));
  const cachedKeys = new Set(analyses.map((a) => `${a.docSha256}|${a.promptId}@${a.promptVersion}`));
  // extracted documents in the window, listed as `run analyse` lists them (needs_ocr and fetched link letters left out): real input sizes
  const stage = new PrismaAnalyseStageRepo(db, blobs);
  const sinceAt = new Date(`${since}T00:00:00+05:30`);
  const listed = (await stage.listToAnalyse([...new Set(prompts.flatMap((p) => p.appliesTo))])).filter((d) => d.filedAt && d.filedAt >= sinceAt);
  const realDocs: PlanDoc[] = [];
  for (const d of listed) {
    const text = await stage.textByPage(d);
    realDocs.push({ id: d.id, sha256: d.sha256, docType: d.docType, stockId: d.stockId, filedAt: d.filedAt!, pages: d.pageCount ?? null, pageBytes: text.map((t) => Buffer.byteLength(t.trim())) });
  }
  const useReal = realDocs.length > 0;
  const docBytes = realDocs.map((d) => d.pageBytes.reduce((a, b) => a + b, 0));
  // the tenants as `ce tenants sync` would store them (synced or not on this database)
  const { tenants } = resolveTenants(loadTenants(), await new PrismaTenantRepo(db).stocks());
  const clientSpecs = loadTenantClients(tenants, prompts);
  const clients = tenants.flatMap((t) => (clientSpecs.get(t.id) ?? []).map((c) => ({ tenant: t.id, stocks: t.stockIds.length, prompt: c.prompt, corePrompt: prompts.find((p) => p.id === c.extends), stockIds: t.stockIds, sourceDocs: c.sourceDocs })));
  const plan = planBackfillLlm({ stocks, quarters, settings, bytesPerPage, maxDocBytes, core: prompts, clients, scenario: digest.find((p) => p.id === 'scenario_writer') ?? null, stored, cached, ...(useReal ? { docs: realDocs, cachedKeys } : {}) });
  const fig = (inr: number) => fmtFigures(settings, figuresFromInrGst(settings, inr));
  const nseSecs = (n: number) => `${Math.ceil(n / 0.2 / 60)} min at 0.2 req/s`;
  console.log(`backfill dry run (0 requests, 0 LLM calls): ${stocks} active stocks × ${quarters} quarters, filed since ${since} (IST); ${useReal
    ? `input per call = each extracted document's real text (first max_input_pages pages): ${realDocs.length} analysable docs (${new Set(realDocs.map((d) => d.sha256)).size} sha256), largest ${Math.max(...docBytes)} B, median ${[...docBytes].sort((a, b) => a - b)[Math.floor(docBytes.length / 2)]} B`
    : `input per call ≤ min(max_input_pages × ${bytesPerPage}, ${maxDocBytes}) bytes (no extracted docs yet: projection)`}`);
  console.log(`stored in the window: ${Object.entries(stored).map(([t, n]) => `${t} ${n}`).join(', ') || 'none'}; not fetched yet (non-OTHER, not audio, not linked): ${toFetch.length}`);
  console.log('\n| # | stage | command (ce --db <name> …) | exchange requests | LLM |\n|---|---|---|---|---|');
  console.log(`| 1 | discover (NSE, D35) | nse list --since ${since} | www.nseindia.com ${stocks} + ≤ 1 warm-up (${nseSecs(stocks + 1)}) | 0 |`);
  const projectedDocs = Math.max(stocks * quarters * 3, toFetch.length);
  console.log(`| 2 | fetch | run fetch --no-cooldown | nsearchives.nseindia.com: ${toFetch.length} stored now; ≈ ${projectedDocs} after step 1 (results, transcript, deck per stock-quarter, + annual reports in the window) (${nseSecs(projectedDocs)}) | 0 |`);
  console.log('| 3 | extract | run extract | 0 | 0 |');
  console.log('| 4 | links | run links | company hosts only (BSE and NSE link letters, D79; ≤ 1 PDF per letter + ≤ 3 redirects) | 0 |');
  const a = plan.rows.filter((r) => r.stage !== 'scenarios');
  console.log(`| 5 | analyse + client layer | run analyse --backfill | 0 | ${a.reduce((n, r) => n + r.calls, 0)} calls, worst ₹${plan.analyseWorstInr.toFixed(0)} (cap budget_inr_backfill ₹${settings.budget_inr_backfill}) |`);
  console.log('| 6 | signals | run signals | 0 | 0 |');
  const sc = plan.rows.find((r) => r.stage === 'scenarios');
  console.log(`| 7 | scenarios | scenarios --budget-inr <N> | 0 | ${sc?.calls ?? 0} calls, worst ₹${(sc?.worstInr ?? 0).toFixed(0)} (per-run cap; under budget_inr_daily the backfill day's spend would block it) |`);
  console.log('| 8 | digest | digest | 0 | 0 (scenarios from the cache) |');
  const gst = `${Math.round(settings.gst * 100)}% GST`;
  console.log(`\n| stage | prompt | calls | cached | worst ₹ / call | worst ₹ (incl ${gst}, standard) |\n|---|---|---|---|---|---|`);
  for (const r of plan.rows) console.log(`| ${r.stage} | ${r.item} | ${r.calls} | ${r.cached} | ${r.perCallInr.toFixed(2)} | ${r.worstInr.toFixed(0)} |`);
  console.log(`| total | | ${plan.calls} | | | ${plan.worstInr.toFixed(0)} |`);
  // D81: the analyse + client calls can go as one Message Batch (batch_price × the standard price); scenarios stay direct
  const scenWorst = sc?.worstInr ?? 0;
  const batchAnalyse = plan.analyseWorstInr * settings.batch_price;
  console.log(`\nworst case at ₹${settings.usd_inr}/$ and ${gst}, standard (run analyse --backfill):`);
  console.log(`  analyse + client: ${fig(plan.analyseWorstInr)}`);
  console.log(`  scenarios:        ${fig(scenWorst)}`);
  console.log(`  total:            ${fig(plan.worstInr)}`);
  console.log(`worst case with batch (run analyse --backfill --batch: ${Math.round(settings.batch_price * 100)} % of the API price; scenarios sent directly):`);
  console.log(`  analyse + client: ${fig(batchAnalyse)}`);
  console.log(`  scenarios:        ${fig(scenWorst)}`);
  console.log(`  total:            ${fig(batchAnalyse + scenWorst)}`);
  const need = Math.ceil(plan.analyseWorstInr / 100) * 100;
  const needBatch = Math.ceil(batchAnalyse / 100) * 100;
  console.log(`\nbudget_inr_backfill now ₹${settings.budget_inr_backfill} (compared with the incl-GST ₹)${settings.budget_inr_backfill >= plan.analyseWorstInr ? ' (covers the analyse worst case)' : `: below the analyse worst case ₹${plan.analyseWorstInr.toFixed(0)} (batch ₹${batchAnalyse.toFixed(0)}); the run would stop at the cap with a backlog`}`);
  console.log(`change to approve (config/settings.yaml): budget_inr_backfill: ${settings.budget_inr_backfill} → budget_inr_backfill: ${need} (standard) or ${needBatch} (batch)`);
  console.log(`stop: ${BILLING_STOP}`);
  console.log(`      ${BUDGET_STOP}`);
  console.log('do not use `ce backfill --quarters N` (non-dry) for this: its discover is the per-stock BSE listing (1 api.bseindia.com request per stock, over the D35 cap of 10)');
  return 0;
}

/** B-21 `ce audit`: per-stock BSE listing of a seeded random sample vs the stored documents (capped, read-only). */
async function audit(db: Db, stocks: StockRow[], v: { days?: string; sample?: string; seed?: string; 'max-api'?: string }, over: Partial<PoliteClientOptions>): Promise<number> {
  const days = positiveInt(v.days, '--days', 5);
  const n = positiveInt(v.sample, '--sample', 20);
  const seed = v.seed === undefined ? Date.now() % 2 ** 31 : positiveInt(v.seed, '--seed', 1);
  const maxApi = positiveInt(v['max-api'], '--max-api', 10); // D35: BSE blocked after ~12–14 api calls
  const until = new Date();
  const since = new Date(istDayStart(istDay(until)).getTime() - (days - 1) * 86_400_000);
  const http = bseClient(undefined, {}, { ...over, maxRequests: { [API_HOST]: maxApi } });
  const bse = new BseSource(http);
  const sample = sampleStocks(stocks.filter((s) => s.bseCode), n, seed);
  console.log(`audit: ${sample.length} of ${stocks.length} stocks (seed ${seed}), ${AUDIT_TYPES.join(' / ')} filed ${since.toISOString()} .. ${until.toISOString()}; cap ${maxApi} api requests`);
  try {
    const r = await runAudit({
      stocks: sample, since, until,
      list: (s) => bse.listFilings(s, since, until),
      stored: (stockId) => db.document.findMany({ where: { stockId, filedAt: { gte: new Date(since.getTime() - 3600_000), lte: until } }, select: { source: true, sourceId: true, filedAt: true } }),
    });
    console.log('| stock | per-stock BSE | via BSE | via NSE | missed |\n|---|---|---|---|---|');
    for (const x of r.rows) console.log(`| ${x.symbol} | ${x.note ?? x.listed} | ${x.viaBse} | ${x.viaNse} | ${x.missed.length}${x.missed.length ? ` (${x.missed.map((m) => `${m.docType} ${m.sourceId} ${m.filedAt.toISOString()} ${m.title}`).join('; ')})` : ''} |`);
    console.log(`audited ${r.audited}/${sample.length}; missed ${r.missedTotal}; not audited (cap) ${r.notAudited}`);
    return r.missedTotal === 0 && r.notAudited === 0 ? 0 : 1;
  } finally {
    console.log(`api.bseindia.com requests: ${http.requests(API_HOST)}`);
  }
}

/**
 * B-27 `ce prompt test`: a client prompt on the tenant's past filings, not activated. Prints the worst-case reservation
 * before any call and stops over the cap; counts signal and digest_send rows before and after (both must not change).
 */
async function promptTest(db: Db, blobs: LocalBlobStore, v: { tenant?: string; prompt?: string; 'last-quarter'?: boolean; docs?: string; 'budget-inr'?: string; out?: string }): Promise<number> {
  if (!v.tenant || !v.prompt || !v['last-quarter']) throw new WatchlistError('--tenant, --prompt and --last-quarter are required');
  const tenant = loadTenants().find((t) => t.id === v.tenant);
  if (!tenant) throw new WatchlistError(`no tenant "${v.tenant}" in config/tenants.yaml`);
  const cores = loadPromptRegistry().prompts;
  const client = loadClientPrompt(`${TENANT_PROMPTS_DIR}/${tenant.id}/prompts/${v.prompt}.yaml`, cores);
  const { tenants } = resolveTenants([tenant], await new PrismaTenantRepo(db).stocks());
  const ids = v.docs?.split(',').map(Number);
  if (ids?.some((n) => !Number.isInteger(n))) throw new WatchlistError('--docs: comma-separated document ids');
  const repo = new PrismaClientDocRepo(db, blobs);
  const since = new Date(Date.now() - 92 * 86_400_000);
  let docs = await repo.list({ stockIds: tenants[0]!.stockIds, docTypes: client.prompt.appliesTo, ...(ids ? { ids } : { since }) });
  if (client.sourceDocs && docs.length) {
    // D66: one document per stock and quarter, by the prompt's source_docs preference (asked ids: their stocks and quarters)
    const from = ids ? new Date(Math.min(...docs.map((d) => d.filedAt.getTime())) - 45 * 86_400_000) : since;
    const candidates = await repo.list({ stockIds: [...new Set(docs.map((d) => d.stockId))], docTypes: client.sourceDocs, since: from });
    const chosen = chooseClientDocs(ids ? docs : null, candidates, client.sourceDocs);
    for (const n of chosen.notes) console.error(`  ${n}`);
    docs = chosen.docs;
  }
  const settings = loadLlmSettings();
  const cap = v['budget-inr'] ? Number(v['budget-inr']) : settings.budget_inr_daily;
  if (!(cap > 0)) throw new WatchlistError('--budget-inr must be a positive number');
  console.error(`prompt test: ${client.id}@${client.version} (extends ${client.extends}) for ${tenant.id}: ${docs.length} document(s)${ids ? ` of ${ids.length} asked` : ' filed in the last 92 days'}`);
  const before = { signals: await db.signal.count(), sends: await db.digest.count() };
  const spend = new RunSpendRepo(new PrismaSpendRepo(db));
  const llm = new AnthropicLLMClient({ settings: { ...settings, budget_inr_daily: cap }, spend });
  const r = await runPromptTest({ client, cores, tenantId: tenant.id, docs, repo, llm, analyses: new PrismaAnalysisRepo(db), settings, capInr: cap });
  console.log(`worst-case reservation: ${money(r.reserveInr)} for ${docs.length} call(s); cap ₹${cap} (this run)`);
  if (r.stopped) {
    console.error(`STOPPED: worst case ₹${r.reserveInr.toFixed(2)} incl GST > cap ₹${cap}; no call sent`);
    return 1;
  }
  for (const s of r.sections) console.log(`  ${s.docLabel}: answered ${s.counts.answered}, not addressed ${s.counts.notAddressed}, quote failed ${s.counts.quoteFailed}; display facts ${s.facts.length} (dropped ${s.droppedFacts})`);
  for (const f of r.failed) console.log(`  ${f.doc}: FAILED ${f.error}`);
  for (const d of r.coreMissing) console.log(`  ${d}: no cached core output (client prompt ran without it)`);
  const after = { signals: await db.signal.count(), sends: await db.digest.count() };
  console.log(`llm calls: ${r.calls}; spent ${money(r.spentInr)} (this run)`);
  console.log(`signal rows written: ${after.signals - before.signals}; digest rows written: ${after.sends - before.sends}`);
  const out = v.out ?? `data/prompt-tests/${tenant.id}-${client.id}.md`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderAnswersMarkdown(r.sections, `# ${client.id}@${client.version} for ${tenant.id} (ce prompt test, ${new Date().toISOString()})`));
  console.log(`answers -> ${out}`);
  return r.failed.length ? 1 : 0;
}
