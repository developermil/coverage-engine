// B-07b live proof (session-7 next.md step 1): the xbrl-fetch stage on the first N pending RESULTS filings of the database in
// DATABASE_URL, with at most 10 requests across all hosts. PoliteClient only (honest UA from config/sources.yaml), no retries,
// no cool-down waits; after any non-200 answer no further request is sent; every list body is saved under data/b07b/. BSE only (D57: NSE's results list is frozen).
// Usage: DATABASE_URL=<ce_b31p url> node apps/engine/scripts/live-xbrl-fetch.ts [first=3]
// One-stock re-proof (D58): ... [first] --symbol=IDFCFIRSTB --list=<saved list .json> --max=2 --refetch
//   --list reads the scrip's BSE list from a saved body (0 api requests); --refetch first clears that stock's xbrl/computed
//   metric rows and its RESULTS docs' xbrl_status, so its filing is pending again; --max lowers the request cap.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createDb } from '@ce/db';
import { loadSourcesConfig } from '../src/config/sources.ts';
import { PrismaMetricRepo } from '../src/metrics/prisma-repo.ts';
import { BseSource, bseClient, parseXbrlList } from '../src/sources/bse.ts';
import { lenientFetch } from '../src/sources/http.ts';
import { PrismaXbrlFetchRepo } from '../src/stages/prisma-xbrl-fetch-repo.ts';
import { runXbrlFetch } from '../src/stages/xbrl-fetch.ts';

const flag = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const MAX = Math.min(10, Number(flag('max') ?? 10));
const first = Number(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 3);
const symbol = flag('symbol');
const savedList = flag('list');
// --cached=<dir>: a file whose name is already saved there is read from disk (no request);
// --lenient: send with the app's folded-header parser at once (BSE www answered a folded header, D58), so one try costs 1 request
const cached = flag('cached');
const lenient = process.argv.includes('--lenient');
const db = createDb();
const dbName = new URL(process.env.DATABASE_URL ?? '').pathname.slice(1);
if (dbName !== 'ce_b31p') throw new Error(`live proof runs on ce_b31p only, not ${dbName || '(none)'}`);

let n = 0;
let stopped: string | null = null;
const capped: typeof fetch = async (input, init) => {
  const base = String(input).split('/').at(-1)!;
  if (cached && existsSync(`${cached}/${base}`)) {
    console.log(`  ${String(input)} read from ${cached}/${base} (no request)`);
    return new Response(readFileSync(`${cached}/${base}`));
  }
  if (stopped) throw new Error(`stopped after ${stopped}; not sending ${String(input)}`);
  if (++n > MAX) throw new Error(`request cap ${MAX} reached; not sending ${String(input)}`);
  const res = lenient ? await lenientFetch(String(input), { headers: init?.headers as Record<string, string> }) : await fetch(input, init);
  console.log(`  #${n} ${res.status} ${String(input)} at ${new Date().toISOString()}`);
  if (res.status !== 200) stopped = `#${n} ${res.status}`;
  if (res.status === 200 && base.endsWith('.html')) {
    writeFileSync(new URL(`../../../data/b07b/${base}`, import.meta.url), await res.clone().text());
    console.log(`  saved data/b07b/${base}`);
  }
  const scrip = /Corp_FinanceResult_ng_new.*SCRIP_CD=(\d+)/.exec(String(input))?.[1];
  if (scrip) {
    // every list body is kept (session-8 Q2), so a later 404 can be checked against what BSE listed
    const out = new URL('../../../data/b07b/', import.meta.url);
    mkdirSync(out, { recursive: true });
    const name = `live-list-${scrip}-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}.json`;
    writeFileSync(new URL(name, out), await res.clone().text());
    console.log(`  saved data/b07b/${name}`);
  }
  return res;
};
const over = {
  retries: 0,
  cooldown: undefined,
  fetch: capped,
  lenientFetch: async (url: string) => {
    throw new Error(`folded-header fallback disabled in this capped run: ${url}`);
  },
  log: (m: string) => console.log(`  http: ${m}`),
};
const cfg = loadSourcesConfig();
const bseHttp = bseClient(cfg.bse, {}, over);
const repo = new PrismaXbrlFetchRepo(db);
const bse = new BseSource(bseHttp);
if (symbol) {
  const stock = await db.stock.findFirstOrThrow({ where: { nseSymbol: symbol } });
  if (process.argv.includes('--refetch')) {
    const m = await db.metric.deleteMany({ where: { stockId: stock.id, method: { in: ['xbrl', 'computed'] } } });
    const d = await db.document.updateMany({ where: { stockId: stock.id, docType: 'RESULTS' }, data: { xbrlStatus: null, xbrlError: null } });
    console.log(`refetch ${symbol}: ${m.count} metric rows deleted, ${d.count} docs reset to pending`);
  }
  const all = repo.listXbrlPending.bind(repo);
  repo.listXbrlPending = async () => (await all()).filter((d) => d.stockId === stock.id);
}
if (savedList) {
  const body = JSON.parse(readFileSync(savedList, 'utf8')) as unknown;
  bse.listResultsXbrl = async (code) => {
    console.log(`  list ${code} read from ${savedList} (no request)`);
    return parseXbrlList(body);
  };
}
try {
  const r = await runXbrlFetch({ repo, metrics: new PrismaMetricRepo(db), bse, first, log: (m) => console.log(`  ${m}`) });
  console.log(`xbrl: job_run ${r.jobRunId} ok=${r.ok} pending_handled=${r.nIn} ingested=${r.nOut} skipped=${r.skipped} failed=${r.failed} metric_rows=${r.rows}`);
  if (r.error) console.log(`  error: ${r.error}`);
} catch (err) {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  console.log(`requests: ${n} (${['api.bseindia.com', 'www.bseindia.com'].map((h) => `${h} ${bseHttp.requests(h)}`).join(', ')}; the client also counts sends the cap refused)`);
  await db.$disconnect();
}
