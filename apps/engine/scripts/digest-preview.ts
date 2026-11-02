// B-27c (D67 (3)): render one tenant's digest from a named database with its client prompts loaded from
// tenants/<id>/prompts/*.yaml whether or not they are activated, so the analyst can look at the checklist blocks before
// activation. Read only: 0 LLM calls, 0 requests, 0 rows written.
//   node apps/engine/scripts/digest-preview.ts --db ce_b27 --tenant analyst-bfsi-01 --date 2026-10-26 [--days 7] --out .review/digest-preview.html
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createDb, loadEnv } from '@ce/db';
import { PrismaClientDocRepo } from '../src/analyse/prisma-client.ts';
import { LocalBlobStore } from '../src/blob/local.ts';
import { loadDigestSettings, loadLlmSettings } from '../src/config/settings.ts';
import { renderEmailHtml, widthProblems } from '../src/digest/email.ts';
import { loadDigestData } from '../src/digest/prisma-repo.ts';
import { loadClientPrompt, TENANT_PROMPTS_DIR } from '../src/llm/client-prompt.ts';
import { loadPromptRegistry, promptDocInfo } from '../src/llm/prompt.ts';
import { PrismaTenantRepo } from '../src/tenants/prisma-repo.ts';
import { buildTenantDigests, loadTenants, readWatchlistIsins, resolveTenants } from '../src/tenants/tenants.ts';

const { values: v } = parseArgs({ options: { db: { type: 'string' }, tenant: { type: 'string' }, date: { type: 'string' }, days: { type: 'string', default: '7' }, out: { type: 'string' } } });
if (!v.db || !v.tenant || !/^\d{4}-\d{2}-\d{2}$/.test(v.date ?? '') || !v.out) throw new Error('--db, --tenant, --date YYYY-MM-DD and --out are required');

loadEnv();
const url = new URL(process.env.DATABASE_URL ?? '');
url.pathname = `/${v.db}`;
process.env.DATABASE_URL = url.href; // the named database; credentials stay in .env and are never printed
const db = createDb();
try {
  const blobs = new LocalBlobStore(process.env.BLOB_DIR || 'data/blobs');
  const forDate = v.date!;
  const now = new Date(`${forDate}T07:30:00+05:30`);
  const ds = loadDigestSettings();
  const { prompts, skipped } = loadPromptRegistry();
  const { signals, footer } = await loadDigestData(db, { forDate, now, capInr: loadLlmSettings().budget_inr_daily, skippedPrompts: skipped, staleDays: ds.staleDays, ...promptDocInfo(loadPromptRegistry().prompts) });
  const tenantRepo = new PrismaTenantRepo(db);
  const stocks = await tenantRepo.stocks();
  const spec = loadTenants().find((t) => t.id === v.tenant);
  if (!spec) throw new Error(`no tenant "${v.tenant}" in config/tenants.yaml`);
  const [tenant] = resolveTenants([spec], stocks).tenants;
  const dir = join(TENANT_PROMPTS_DIR, spec.id, 'prompts');
  const clients = readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort().map((f) => loadClientPrompt(join(dir, f), prompts));
  const since = new Date(now.getTime() - Number(v.days) * 86_400_000);
  const client = await new PrismaClientDocRepo(db, blobs).sections([{ id: spec.id, stockIds: tenant!.stockIds, clients }], since);
  const { digest } = buildTenantDigests({ tenants: [{ id: spec.id, stockIds: tenant!.stockIds, isins: readWatchlistIsins(spec.watchlistPath) }], stocks, forDate, now, signals, footer, ...ds, client })[0]!;
  const html = await renderEmailHtml(digest);
  mkdirSync(dirname(v.out), { recursive: true });
  writeFileSync(v.out, html);
  const filings = [...(client.get(spec.id)?.values() ?? [])].flat();
  console.log(`preview ${forDate} tenant=${spec.id} db=${v.db} prompts=${clients.map((c) => `${c.id}@${c.version}`).join(',')} since=${since.toISOString().slice(0, 10)}`);
  console.log(`cards=${digest.cards.length} checklist_updates=${digest.checklistUpdates?.length ?? 0} filings_with_checklist=${filings.length} width_problems=${widthProblems(html).length} llm_calls=0 requests=0 -> ${v.out}`);
  for (const s of filings) console.log(`  ${s.docLabel}: ${s.promptId}@${s.version} answered ${s.counts.answered} · not addressed ${s.counts.notAddressed} · quote failed ${s.counts.quoteFailed}${s.facts.length ? ` · facts ${s.facts.map((f) => `${f.label} ${f.value}`).join(', ')}` : ''}`);
} finally {
  await db.$disconnect();
}
