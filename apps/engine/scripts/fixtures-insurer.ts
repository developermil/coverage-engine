// B-07c Q2 (Milind 25 Oct): the insurer fixture from BSE, since NSE's results list has no insurer XBRL. 1 api.bseindia.com
// XBRL list + 1 download for SBILIFE (540719) = at most 2 requests, PoliteClient only (honest UA, 0.2 req/s), no retries, no
// cool-down retry, no inline-XBRL fallback beyond the cap: the first non-200 or block stops the run.
import { mkdirSync, writeFileSync } from 'node:fs';
import { BseSource, bseClient } from '../src/sources/bse.ts';
import { loadSourcesConfig } from '../src/config/sources.ts';

const MAX = 2;
const OUT = new URL('../test/fixtures/xbrl/bfsi/', import.meta.url);
const cfg = loadSourcesConfig().bse;

let n = 0;
const counts: Record<string, number> = {};
const http = bseClient(cfg, {}, {
  minIntervalMs: 5000,
  hostIntervalMs: Object.fromEntries(Object.keys(cfg.hosts).map((h) => [h, 5000])),
  retries: 0,
  cooldown: undefined,
  lenientFetch: async (url) => {
    throw new Error(`folded-header fallback disabled in this capped run: ${url}`);
  },
  log: (m) => console.log(`  http: ${m}`),
  fetch: async (input, init) => {
    if (++n > MAX) throw new Error(`request cap ${MAX} reached; not sending ${String(input)}`);
    const host = new URL(String(input)).host;
    counts[host] = (counts[host] ?? 0) + 1;
    const res = await fetch(input, init);
    console.log(`  #${n} ${res.status} ${String(input)}`);
    return res;
  },
});
const bse = new BseSource(http);
mkdirSync(OUT, { recursive: true });
try {
  const quarters = await bse.listResultsXbrl('540719');
  console.log(`list: ${quarters.length} quarters with XBRL; newest ${quarters.slice(0, 3).map((q) => `${q.periodEnd} ${q.url}`).join(' | ')}`);
  const q = quarters[0];
  if (!q) throw new Error('no results XBRL listed for SBILIFE: stop and report');
  const xml = await bse.downloadXbrl(q);
  const name = `sbilife-${q.periodEnd}-bse.xml`;
  writeFileSync(new URL(name, OUT), xml);
  console.log(`saved insurer ${name} (${xml.length} chars) ${q.url}`);
} catch (err) {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
console.log(`requests: ${n} (${Object.entries(counts).map(([h, c]) => `${h} ${c}`).join(', ')})`);
