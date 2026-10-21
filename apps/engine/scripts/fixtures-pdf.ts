// Materialises the PDF fixtures listed in test/fixtures/{pdf,xbrl}/manifest.json (B-06, B-07) into data/fixtures/pdf (gitignored):
// from BLOB_DIR when the blob exists, else downloaded from BSE (www host, PoliteClient 0.5 req/s). sha256 is checked.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadEnv } from '@ce/db';
import { bseClient } from '../src/sources/bse.ts';

interface FixtureFile {
  name: string;
  url: string;
  sha256: string;
}

loadEnv();
const OUT = 'data/fixtures/pdf';
const BLOBS = process.env.BLOB_DIR || 'data/blobs';
const files = ['pdf', 'xbrl'].flatMap(
  (dir) => (JSON.parse(readFileSync(new URL(`../test/fixtures/${dir}/manifest.json`, import.meta.url), 'utf8')) as { files: FixtureFile[] }).files,
);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const http = bseClient();
mkdirSync(OUT, { recursive: true });
let failed = 0;
for (const f of files) {
  const out = `${OUT}/${f.name}`;
  if (existsSync(out) && sha(readFileSync(out)) === f.sha256) {
    console.log(`ok       ${f.name}`);
    continue;
  }
  const blob = `${BLOBS}/${f.sha256.slice(0, 2)}/${f.sha256}`;
  const bytes = existsSync(blob) ? new Uint8Array(readFileSync(blob)) : await http.get(f.url);
  if (sha(bytes) !== f.sha256) {
    console.error(`MISMATCH ${f.name}: sha256 ${sha(bytes)} != ${f.sha256}`);
    failed++;
    continue;
  }
  writeFileSync(out, bytes);
  console.log(`${existsSync(blob) ? 'copied ' : 'fetched'}  ${f.name}`);
}
process.exitCode = failed ? 1 : 0;
