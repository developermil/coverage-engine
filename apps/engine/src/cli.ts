import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDb } from '@ce/db';
import { LocalBlobStore } from './blob/local.ts';
import { g0LogRow, runG0 } from './gates/g0.ts';
import { ingestXbrl } from './metrics/ingest.ts';
import { PrismaMetricRepo } from './metrics/prisma-repo.ts';
import { ingestPrices } from './prices/ingest.ts';
import { PrismaPriceRepo } from './prices/prisma-repo.ts';
import { loadSourcesConfig } from './config/sources.ts';
import { BseSource, bseClient, istDay, istDayStart, verifyWithLookback } from './sources/bse.ts';
import { runDiscover, runMarketDiscover } from './stages/discover.ts';
import { runFetch } from './stages/fetch.ts';
import { PrismaDiscoverRepo } from './stages/prisma-discover-repo.ts';
import { PrismaFetchRepo } from './stages/prisma-fetch-repo.ts';
import { parseAnalystCsv, parseWatchlistCsv } from './watchlist/csv.ts';
import { PrismaStockRepo } from './watchlist/prisma-repo.ts';
import { runValuation } from './valuation/valuation.ts';
import { parseResultsXbrl } from './xbrl/parse.ts';
import { resolveFromBse } from './watchlist/resolve.ts';
import { type StockRow, Watchlist, WatchlistError } from './watchlist/watchlist.ts';

const USAGE = `usage:
  ce watchlist list
  ce watchlist load [config/watchlist.csv]
  ce watchlist import <analyst.csv> [--date <YYYY-MM-DD>]  (bse_code,nse_symbol,isin,name,industry; every ISIN checked on
                                                       the BSE bhavcopy of that day or the last trading day before; a code
                                                       not traded then is checked up to 5 trading days back)
  ce watchlist add --nse <SYMBOL> --bse <CODE> [--isin <ISIN>] [--name <NAME>]   (ISIN/name looked up on BSE)
  ce watchlist rm <SYMBOL|CODE|ISIN>
  ce discover [--since <YYYY-MM-DD>] [--compare SYM,..] (market-wide list filtered to the watchlist, D31, paged down to
                                                       each day's high-water mark, D32; cold: from the last trading day;
                                                       --since lowers the floor for a catch-up; --compare: per-stock
                                                       listing of those stocks vs stored documents, counted apart)
  ce run discover --since <YYYY-MM-DD>                (per-stock listing; fallback for named failures)
  ce run fetch [--first <N>]                          (non-OTHER docs; --first: only the first N by id)
  ce run xbrl <file.xml>...                          (results XBRL → metric; stock matched by scrip code)
  ce run prices [--date <YYYY-MM-DD>]                 (BSE bhavcopy of that IST day or the last trading day before)
  ce run valuation --date <YYYY-MM-DD>                (pe_ttm + market_cap from price_daily and metric)
  ce g0 --run <N>                                     (appends to handoffs/G0-runs.md)`;

const G0_LOG = 'handoffs/G0-runs.md';
const API_HOST = 'api.bseindia.com';
const NAME_WARNINGS = 'data/watchlist-name-warnings.tsv'; // bse_code, CSV name, BSE name (gitignored)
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
      since: { type: 'string' }, compare: { type: 'string' }, run: { type: 'string' }, first: { type: 'string' }, date: { type: 'string' },
    },
  });
  const [group, cmd, arg] = positionals;
  if (!['watchlist', 'run', 'g0', 'discover'].includes(group ?? '') || (!['g0', 'discover'].includes(group!) && !cmd)) {
    console.error(USAGE);
    return 2;
  }

  const db = createDb();
  const wl = new Watchlist(new PrismaStockRepo(db));
  try {
    if (group === 'run' && cmd === 'discover') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(values.since ?? '')) throw new WatchlistError('--since YYYY-MM-DD is required');
      const since = new Date(`${values.since}T00:00:00+05:30`);
      const r = await runDiscover({ source: new BseSource(), stocks: await wl.list(), repo: new PrismaDiscoverRepo(db), since });
      console.error(`discover: job_run ${r.jobRunId} ok=${r.ok} listed=${r.nIn} inserted=${r.nOut} reclassified=${r.reclassified}${r.error ? ` error=${r.error}` : ''}`);
      return r.ok ? 0 : 1;
    }
    if (group === 'discover') {
      if (values.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.since)) throw new WatchlistError('--since must be YYYY-MM-DD');
      return await discoverMarket(db, await wl.list(), values.since?.replaceAll('-', ''), values.compare);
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
      const blobs = new LocalBlobStore(process.env.BLOB_DIR || 'data/blobs');
      const r = await runFetch({ repo: new PrismaFetchRepo(db), sources: { bse: new BseSource() }, blobs, first });
      console.error(
        `fetch: job_run ${r.jobRunId} ok=${r.ok} to_fetch=${r.nIn} fetched=${r.nOut} failed=${r.failed} ` +
          `bytes_downloaded=${r.bytesDownloaded} bytes_written=${r.bytesWritten}${r.error ? ` error=${r.error}` : ''}`,
      );
      return r.ok ? 0 : 1;
    }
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
    if (err instanceof WatchlistError || (err instanceof Error && err.message.startsWith('watchlist CSV'))) {
      console.error(`error: ${err.message}`);
      return 1;
    }
    throw err;
  } finally {
    await db.$disconnect();
  }
}

/** B-31: market-wide discover, `api.bseindia.com requests: N`, and an optional per-stock cross-check (read-only). */
async function discoverMarket(db: ReturnType<typeof createDb>, stocks: StockRow[], since: string | undefined, compare: string | undefined): Promise<number> {
  const cfg = loadSourcesConfig().bse;
  const http = bseClient(cfg, { marketList: true });
  const bse = new BseSource(http);
  const repo = new PrismaDiscoverRepo(db);
  const startedAt = new Date();
  const r = await runMarketDiscover({
    source: bse, stocks, repo, now: startedAt, since,
    maxPages: cfg.market_list_max_requests, overlapMs: cfg.market_list_overlap_min * 60_000,
  });
  const apiMarket = http.requests(API_HOST);
  console.error(
    `discover: job_run ${r.jobRunId} ok=${r.ok} stocks=${stocks.length} pages=${r.pages} rows_all_scrips=${r.rowsSeen} ` +
      `listed=${r.nIn} inserted=${r.nOut} reclassified=${r.reclassified}${r.error ? ` note=${r.error}` : ''}`,
  );
  for (const p of r.plan) {
    const d = r.days.find((x) => x.day === p.day);
    const from = p.stopAt ? `from mark ${p.stopAt.at.toISOString()} ${p.stopAt.id}` : 'full day';
    console.error(`  ${p.day}: ${from}; ${d ? `pages=${d.pages} rowcnt=${d.rowCount} complete=${d.complete}${d.empty ? ' (BSE sent {})' : ''}` : 'not asked (budget)'}`);
  }
  console.log(`api.bseindia.com requests: ${apiMarket}`);
  if (!r.ok || !compare) return r.ok ? 0 : 1;
  if (r.pending.length) throw new WatchlistError(`--compare needs every planned day complete; pending ${r.pending.join(',')}`);
  // Stored documents (the union of all runs) vs the per-stock listing, from the oldest marked day to this run's start.
  const days = (await repo.marks('bse', '00000000')).map((m) => m.day).sort();
  const floor = istDayStart(days[0] ?? istDay(startedAt));
  let missedTotal = 0;
  console.log(`window ${floor.toISOString()} .. ${startedAt.toISOString()}`);
  console.log('| stock | per-stock | stored (union of runs) | missed | extra |\n|---|---|---|---|---|');
  for (const sym of compare.split(',').map((x) => x.trim().toUpperCase())) {
    const stock = stocks.find((s) => s.nseSymbol === sym);
    if (!stock) throw new WatchlistError(`--compare: ${sym} is not on the watchlist`);
    // Filings that arrived after this run started cannot be stored yet; they are not counted as missed.
    const per = (await bse.listFilings(stock, floor, startedAt)).filter((x) => x.filedAt <= startedAt);
    const stored = await db.document.findMany({ where: { source: 'bse', stockId: stock.id, filedAt: { gte: floor, lte: startedAt } }, select: { sourceId: true } });
    const mine = new Set(stored.map((x) => x.sourceId));
    const perIds = new Set(per.map((x) => x.sourceId));
    const missed = per.filter((x) => !mine.has(x.sourceId));
    const extra = [...mine].filter((id) => !perIds.has(id));
    missedTotal += missed.length;
    console.log(`| ${sym} | ${per.length} | ${mine.size} | ${missed.length}${missed.length ? ` (${missed.map((x) => x.sourceId).join(', ')})` : ''} | ${extra.length} |`);
  }
  console.log(`api.bseindia.com requests (per-stock sample, counted apart): ${http.requests(API_HOST) - apiMarket}`);
  return missedTotal === 0 ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
