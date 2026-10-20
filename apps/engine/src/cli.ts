import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDb } from '@ce/db';
import { LocalBlobStore } from './blob/local.ts';
import { g0LogRow, runG0 } from './gates/g0.ts';
import { BseSource } from './sources/bse.ts';
import { runDiscover } from './stages/discover.ts';
import { runFetch } from './stages/fetch.ts';
import { PrismaDiscoverRepo } from './stages/prisma-discover-repo.ts';
import { PrismaFetchRepo } from './stages/prisma-fetch-repo.ts';
import { parseWatchlistCsv } from './watchlist/csv.ts';
import { PrismaStockRepo } from './watchlist/prisma-repo.ts';
import { resolveFromBse } from './watchlist/resolve.ts';
import { Watchlist, WatchlistError } from './watchlist/watchlist.ts';

const USAGE = `usage:
  ce watchlist list
  ce watchlist load [config/watchlist.csv]
  ce watchlist add --nse <SYMBOL> --bse <CODE> [--isin <ISIN>] [--name <NAME>]   (ISIN/name looked up on BSE)
  ce watchlist rm <SYMBOL|CODE|ISIN>
  ce run discover --since <YYYY-MM-DD>                (IST date)
  ce run fetch [--first <N>]                          (non-OTHER docs; --first: only the first N by id)
  ce g0 --run <N>                                     (appends to handoffs/G0-runs.md)`;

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
      since: { type: 'string' }, run: { type: 'string' }, first: { type: 'string' },
    },
  });
  const [group, cmd, arg] = positionals;
  if (!['watchlist', 'run', 'g0'].includes(group ?? '') || (group !== 'g0' && !cmd)) {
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
