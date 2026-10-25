// B-07c network step (option a, Milind 25 Oct): 1 NSE homepage warm-up + 1 all-company financial-results list + up to 6
// nsearchives XBRL downloads = at most 8 requests, PoliteClient only (honest UA, 0.2 req/s), no retries, no cool-down retry:
// the first non-200 or block stops the run. Picks 2 banks, 1 NBFC, 1 HFC, 1 insurer, 1 capital-markets/fintech from the
// top-50 watchlist. Writes into apps/engine/test/fixtures/xbrl/bfsi/ (XBRL as <symbol>-<periodEnd>-<basis>.xml).
import { mkdirSync, writeFileSync } from 'node:fs';
import { NseSource, nseClient, type NseResultsXbrl } from '../src/sources/nse.ts';

const MAX = 8;
const OUT = new URL('../test/fixtures/xbrl/bfsi/', import.meta.url);
const PICK: [string, number, string[]][] = [
  ['bank', 2, ['HDFCBANK', 'ICICIBANK', 'AXISBANK', 'KOTAKBANK', 'SBIN', 'FEDERALBNK', 'INDUSINDBK', 'IDFCFIRSTB', 'YESBANK', 'RBLBANK', 'AUBANK', 'UNIONBANK', 'BANKBARODA', 'PNB', 'CANBK', 'INDIANB', 'BANKINDIA', 'IOB', 'MAHABANK', 'IDBI']],
  ['nbfc', 1, ['BAJFINANCE', 'SHRIRAMFIN', 'CHOLAFIN', 'MUTHOOTFIN', 'SBICARD', 'LTF', 'TATACAP', 'PFC', 'RECLTD', 'IRFC']],
  ['hfc', 1, ['BAJAJHFL', 'LICHSGFIN', 'PNBHOUSING', 'CANFINHOME', 'AAVAS', 'HOMEFIRST', 'APTUS']],
  ['insurer', 1, ['SBILIFE', 'HDFCLIFE', 'ICICIGI', 'ICICILIFE', 'LICI', 'GICRE']],
  ['capmkt', 1, ['MCX', 'GROWW', 'PAYTM', 'POLICYBZR', 'MOTILALOFS', 'HDFCAMC', 'ICICIAMC', 'NAM-INDIA', 'SBIFUNDS', 'ANGELONE']],
];

let n = 0;
const counts: Record<string, number> = {};
const http = nseClient(undefined, {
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
const nse = new NseSource(http);
mkdirSync(OUT, { recursive: true });
mkdirSync('data/b07c', { recursive: true }); // raw list (~3 MB) stays out of git
try {
  const rows = await nse.financialResults((body) => writeFileSync('data/b07c/nse-results-list.json', body));
  console.log(`list: ${rows.length} rows with an nsearchives XBRL link`);
  if (rows.length === 0) throw new Error('no XBRL links in the list response: stop and report (fallback: BSE over 2 sessions)');
  const latest = new Map<string, NseResultsXbrl>(); // symbol → consolidated if filed, else standalone, latest quarter
  for (const r of rows) {
    const cur = latest.get(r.symbol);
    if (!cur || r.periodEnd > cur.periodEnd || (r.periodEnd === cur.periodEnd && r.consolidated && !cur.consolidated)) latest.set(r.symbol, r);
  }
  const chosen: [string, NseResultsXbrl][] = [];
  for (const [cat, k, prefs] of PICK) {
    const got = prefs.flatMap((s) => latest.get(s) ?? []).slice(0, k);
    if (got.length < k) console.log(`MISSING ${cat}: ${got.length}/${k} in the list (prefs ${prefs.join(' ')})`);
    for (const g of got) chosen.push([cat, g]);
  }
  for (const [cat, r] of chosen) {
    const xml = await nse.downloadXbrl(r.xbrlUrl);
    const name = `${r.symbol.toLowerCase()}-${r.periodEnd}-${r.consolidated ? 'consolidated' : 'standalone'}.xml`;
    writeFileSync(new URL(name, OUT), xml);
    console.log(`saved ${cat} ${name} (${xml.length} chars) ${r.xbrlUrl}`);
  }
} catch (err) {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
console.log(`requests: ${n} (${Object.entries(counts).map(([h, c]) => `${h} ${c}`).join(', ')})`);
