// B-07b Q2 probe (session-8 next.md, Milind's answer to session-7 Q2): at most 4 requests in all to find the bank XBRL URL of
// IDFCFIRSTB (539437) Q2 FY27, stopping on the first 200 of a file URL. PoliteClient only (honest UA), no retries. Every body is
// saved under data/b07b/. The running count across invocations is kept in data/b07b/probe-count.txt so the cap holds in total.
// Usage: node apps/engine/scripts/probe-bank-xbrl.ts list | <XBRLFILES url> [...]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadSourcesConfig } from '../src/config/sources.ts';
import { bseClient } from '../src/sources/bse.ts';
import { HttpError } from '../src/sources/http.ts';

const MAX = 4;
const OUT = new URL('../../../data/b07b/', import.meta.url);
const COUNT = new URL('probe-count.txt', OUT);
mkdirSync(OUT, { recursive: true });
let n = existsSync(COUNT) ? Number(readFileSync(COUNT, 'utf8')) : 0;

const http = bseClient(loadSourcesConfig().bse, {}, {
  retries: 0,
  cooldown: undefined,
  lenientFetch: async (url) => {
    throw new Error(`folded-header fallback disabled in this capped run: ${url}`);
  },
  log: (m) => console.log(`  http: ${m}`),
  fetch: async (input, init) => {
    if (n >= MAX) throw new Error(`request cap ${MAX} reached; not sending ${String(input)}`);
    writeFileSync(COUNT, String(++n));
    const res = await fetch(input, init);
    console.log(`  #${n} ${res.status} ${String(input)} at ${new Date().toISOString()}`);
    return res;
  },
});

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const targets = process.argv.slice(2);
try {
  for (const t of targets) {
    const list = t === 'list';
    const url = list
      ? `https://api.bseindia.com/BseIndiaAPI/api/Corp_FinanceResult_ng_new/w?${new URLSearchParams({ SCRIP_CD: '539437', FlagDur: '7', HFQ: '', ISUBGROUP_CODE: '', segment: 'C' })}`
      : t;
    try {
      const body = new TextDecoder().decode(await http.get(url, list ? { Accept: 'application/json', Referer: 'https://www.bseindia.com/' } : { Accept: 'text/html' }));
      const name = list ? `bse-xbrl-list-539437-${stamp}.json` : `${url.split('/').pop()}`;
      writeFileSync(new URL(name, OUT), body);
      console.log(`saved data/b07b/${name} (${body.length} chars)`);
      if (!list) break; // first 200 of a file URL ends the probe
    } catch (err) {
      if (!(err instanceof HttpError) || list) throw err;
      console.log(`  ${err.status}: ${url}`);
    }
  }
} catch (err) {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
console.log(`requests so far: ${n} of ${MAX}`);
