// B-07c Q2 follow-up (Milind 25 Oct): exactly 1 request for the inline-XBRL .html of the SBILIFE quarter whose listed IFLI
// .xml returned 404 (scripts/fixtures-insurer.ts, 13bbc64). PoliteClient only (honest UA), no retries, no list call: the URL
// is the listed one with .xml → .html. Saved as fetched (no parsing tonight) when the status is 200.
import { mkdirSync, writeFileSync } from 'node:fs';
import { bseClient } from '../src/sources/bse.ts';
import { loadSourcesConfig } from '../src/config/sources.ts';

const MAX = 1;
const URL_HTML = 'https://www.bseindia.com/XBRLFILES/IFLIDuplicateUploadDocument/IFLI_540719_2472026165251_IFLI.html';
const OUT = new URL('../test/fixtures/xbrl/bfsi/', import.meta.url);
const cfg = loadSourcesConfig().bse;

let n = 0;
const http = bseClient(cfg, {}, {
  retries: 0,
  cooldown: undefined,
  lenientFetch: async (url) => {
    throw new Error(`folded-header fallback disabled in this capped run: ${url}`);
  },
  log: (m) => console.log(`  http: ${m}`),
  fetch: async (input, init) => {
    if (++n > MAX) throw new Error(`request cap ${MAX} reached; not sending ${String(input)}`);
    const res = await fetch(input, init);
    console.log(`  #${n} ${res.status} ${String(input)} at ${new Date().toISOString()}`);
    return res;
  },
});
try {
  const html = new TextDecoder().decode(await http.get(URL_HTML, { Accept: 'text/html' }));
  mkdirSync(OUT, { recursive: true });
  const name = 'sbilife-2026-06-30-bse-ifli.html';
  writeFileSync(new URL(name, OUT), html);
  console.log(`saved ${name} (${html.length} chars)`);
} catch (err) {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
console.log(`requests: ${n}`);
