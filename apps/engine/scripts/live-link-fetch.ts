// B-11b live proof (session-10 next.md step 2): the links stage on the database in DATABASE_URL (ce_b11b only, a copy of
// ce_b19 with its 19 fetched BSE TRANSCRIPT filings). First extracts those 19 from their stored blobs (no request), then runs
// the stage with the app's PoliteLinkFetcher (one PoliteClient per company host, honest UA from config/sources.yaml,
// 0.5 req/s), then extracts the fetched transcripts. At most --max requests in all (default 10; redirect hops included,
// D61), no retries; a 403 stops the run (the stage throws). Company hosts only: a URL on an exchange host is refused unsent.
// --lenient (session-9 Q1): send with the folded-header parser at once, so one try costs 1 request.
// Usage: DATABASE_URL=<ce_b11b url> node apps/engine/scripts/live-link-fetch.ts [--lenient] [--max=N]
import { createDb } from '@ce/db';
import { LocalBlobStore } from '../src/blob/local.ts';
import { intervalMs, loadSourcesConfig } from '../src/config/sources.ts';
import { PdfExtractor } from '../src/extract/pdf.ts';
import { lenientFetch } from '../src/sources/http.ts';
import { runExtract } from '../src/stages/extract.ts';
import { PoliteLinkFetcher, runLinkFetch } from '../src/stages/link-fetch.ts';
import { PrismaExtractRepo } from '../src/stages/prisma-extract-repo.ts';
import { PrismaLinkFetchRepo } from '../src/stages/prisma-link-fetch-repo.ts';

const MAX = Number(process.argv.find((a) => a.startsWith('--max='))?.slice(6) ?? 10);
const lenient = process.argv.includes('--lenient');
const dbName = new URL(process.env.DATABASE_URL ?? '').pathname.slice(1);
if (dbName !== 'ce_b11b') throw new Error(`live proof runs on ce_b11b only, not ${dbName || '(none)'}`);
const db = createDb();
const blobs = new LocalBlobStore(process.env.BLOB_DIR || 'data/blobs');

let n = 0;
const capped: typeof fetch = async (input, init) => {
  const url = String(input);
  if (/(^|\.)(bseindia\.com|nseindia\.com)$/i.test(new URL(url).hostname)) throw new Error(`exchange host refused in this run: ${url}`);
  if (++n > MAX) throw new Error(`request cap ${MAX} reached; not sending ${url}`);
  const res = lenient ? await lenientFetch(url, { headers: init?.headers as Record<string, string> }) : await fetch(url, init);
  console.log(`  #${n} ${res.status} ${res.headers.get('content-type') ?? '-'} ${url} at ${new Date().toISOString()}`);
  return res;
};
const extract = (only: { source: string }) => {
  const repo = new PrismaExtractRepo(db);
  const all = repo.listToExtract.bind(repo);
  // only the BSE TRANSCRIPT letters (first pass) or the fetched transcripts (second pass), not the rest of the copy
  repo.listToExtract = async () => {
    const ids = new Set((await db.document.findMany({ where: { docType: 'TRANSCRIPT', ...only }, select: { id: true } })).map((d) => d.id));
    return (await all()).filter((d) => ids.has(d.id));
  };
  return runExtract({ repo, extractor: new PdfExtractor(blobs), blobs, log: (m) => console.log(`  ${m}`) });
};

const cfg = loadSourcesConfig().bse;
const fetcher = new PoliteLinkFetcher({ userAgent: cfg.user_agent, minIntervalMs: intervalMs(0.5), retries: 0, backoffMs: 2000, fetch: capped, log: (m) => console.log(`  http: ${m}`) });
try {
  const e1 = await extract({ source: 'bse' });
  console.log(`extract (letters, from stored blobs, 0 requests): to_extract=${e1.nIn} extracted=${e1.nOut} failed=${e1.failed}`);
  const r = await runLinkFetch({ repo: new PrismaLinkFetchRepo(db), blobs, fetcher, log: (m) => console.log(`  ${m}`) });
  console.log(`links: job_run ${r.jobRunId} ok=${r.ok} letters_read=${r.nIn} fetched=${r.nOut} link_only=${r.linkOnly} transcripts=${r.transcripts} failed=${r.failed}`);
  if (r.error) console.log(`  error: ${r.error}`);
  const e2 = await extract({ source: 'link' });
  console.log(`extract (fetched transcripts): to_extract=${e2.nIn} extracted=${e2.nOut} failed=${e2.failed} needs_ocr=${e2.needsOcr}`);
} catch (err) {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  console.log(`requests: ${n} (${Object.entries(fetcher.requests()).map(([h, k]) => `${h} ${k}`).join(', ') || 'none'})`);
  await db.$disconnect();
}
