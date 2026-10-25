// B-07b live proof (session-7 next.md step 1): the xbrl-fetch stage on the first N pending RESULTS filings of the database in
// DATABASE_URL, with at most 10 requests across all hosts. PoliteClient only (honest UA from config/sources.yaml), no retries,
// no cool-down waits; after any non-200 answer no further request is sent. The NSE session is reused when stored (D54).
// Usage: DATABASE_URL=<ce_b31p url> node apps/engine/scripts/live-xbrl-fetch.ts [first=3]
import { createDb } from '@ce/db';
import { loadSourcesConfig } from '../src/config/sources.ts';
import { PrismaMetricRepo } from '../src/metrics/prisma-repo.ts';
import { BseSource, bseClient } from '../src/sources/bse.ts';
import { NseSource, nseClient, nseSession } from '../src/sources/nse.ts';
import { PrismaXbrlFetchRepo } from '../src/stages/prisma-xbrl-fetch-repo.ts';
import { runXbrlFetch } from '../src/stages/xbrl-fetch.ts';

const MAX = 10;
const first = Number(process.argv[2] ?? 3);
const db = createDb();
const dbName = new URL(process.env.DATABASE_URL ?? '').pathname.slice(1);
if (dbName !== 'ce_b31p') throw new Error(`live proof runs on ce_b31p only, not ${dbName || '(none)'}`);

let n = 0;
let stopped: string | null = null;
const capped: typeof fetch = async (input, init) => {
  if (stopped) throw new Error(`stopped after ${stopped}; not sending ${String(input)}`);
  if (++n > MAX) throw new Error(`request cap ${MAX} reached; not sending ${String(input)}`);
  const res = await fetch(input, init);
  console.log(`  #${n} ${res.status} ${String(input)} at ${new Date().toISOString()}`);
  if (res.status !== 200) stopped = `#${n} ${res.status}`;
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
const nseHttp = cfg.nse?.enabled ? nseClient(cfg.nse, over) : null;
const nse = nseHttp ? new NseSource(nseHttp, undefined, { session: nseSession() }) : null;
try {
  const r = await runXbrlFetch({ repo: new PrismaXbrlFetchRepo(db), metrics: new PrismaMetricRepo(db), nse, bse: new BseSource(bseHttp), first, log: (m) => console.log(`  ${m}`) });
  console.log(`xbrl: job_run ${r.jobRunId} ok=${r.ok} pending_handled=${r.nIn} ingested=${r.nOut} skipped=${r.skipped} failed=${r.failed} metric_rows=${r.rows}`);
  if (r.error) console.log(`  error: ${r.error}`);
  console.log(`  NSE session reused: ${nse?.sessionReused() ?? false}`);
} catch (err) {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  const hosts = ['www.nseindia.com', 'nsearchives.nseindia.com', 'api.bseindia.com', 'www.bseindia.com'];
  console.log(`requests: ${n} (${hosts.map((h) => `${h} ${(h.includes('nse') ? nseHttp : bseHttp)?.requests(h) ?? 0}`).join(', ')})`);
  await db.$disconnect();
}
