import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDb } from '@ce/db';
import { BseSource } from './sources/bse.ts';
import { parseWatchlistCsv } from './watchlist/csv.ts';
import { PrismaStockRepo } from './watchlist/prisma-repo.ts';
import { resolveFromBse } from './watchlist/resolve.ts';
import { Watchlist, WatchlistError } from './watchlist/watchlist.ts';

const USAGE = `usage:
  ce watchlist list
  ce watchlist load [config/watchlist.csv]
  ce watchlist add --nse <SYMBOL> --bse <CODE> [--isin <ISIN>] [--name <NAME>]   (ISIN/name looked up on BSE)
  ce watchlist rm <SYMBOL|CODE|ISIN>`;

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { nse: { type: 'string' }, bse: { type: 'string' }, isin: { type: 'string' }, name: { type: 'string' } },
  });
  const [group, cmd, arg] = positionals;
  if (group !== 'watchlist' || !cmd) {
    console.error(USAGE);
    return 2;
  }

  const db = createDb();
  const wl = new Watchlist(new PrismaStockRepo(db));
  try {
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
