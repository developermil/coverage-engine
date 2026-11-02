// S39 Step 1: card count per quality-bar option for a tenant on IST dates, with each stock in/out. Read only: 0 LLM, 0 requests,
// 0 rows written.   node apps/engine/scripts/card-bar.ts <db> <tenant> <YYYY-MM-DD>...
import { createDb, loadEnv } from '@ce/db';
import { loadDigestSettings } from '../src/config/settings.ts';
import { loadDigestData } from '../src/digest/prisma-repo.ts';
import { PrismaTenantRepo } from '../src/tenants/prisma-repo.ts';
import { buildTenantDigests, loadTenants, readWatchlistIsins } from '../src/tenants/tenants.ts';
import { loadPromptRegistry, promptDocInfo } from '../src/llm/prompt.ts';

const [dbName, tenant, ...dates] = process.argv.slice(2);
if (!dbName || !tenant || !dates.length || !dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) throw new Error('usage: card-bar.ts <db> <tenant> <YYYY-MM-DD>...');
loadEnv();
const url = new URL(process.env.DATABASE_URL ?? '');
url.pathname = `/${dbName}`;
process.env.DATABASE_URL = url.href; // credentials stay in .env and are never printed
const db = createDb();
type Row = { sym: string; score: number; sev5: boolean; types4: number };
const options: [string, (r: Row) => boolean][] = [
  ['>=4 (now)', (r) => r.score >= 4 || r.sev5],
  ['>=5', (r) => r.score >= 5 || r.sev5],
  ['>=6', (r) => r.score >= 6 || r.sev5],
  ['>=7', (r) => r.score >= 7 || r.sev5],
  ['>=5 pure', (r) => r.score >= 5],
  ['>=6 pure', (r) => r.score >= 6],
  ['sev5|2x sev4 types|>=6', (r) => r.sev5 || r.types4 >= 2 || r.score >= 6],
];
try {
  for (const forDate of dates) {
    const now = new Date(`${forDate}T07:30:00+05:30`);
    const ds = loadDigestSettings();
    const { signals, footer } = await loadDigestData(db, { forDate, now, capInr: 200, skippedPrompts: [], staleDays: ds.staleDays, ...promptDocInfo(loadPromptRegistry().prompts) });
    const tenantRepo = new PrismaTenantRepo(db);
    const tenants = await tenantRepo.load();
    const isins = new Map(loadTenants().map((t) => [t.id, readWatchlistIsins(t.watchlistPath)]));
    const digests = buildTenantDigests({ tenants: tenants.map((t) => ({ ...t, isins: isins.get(t.id) })), stocks: await tenantRepo.stocks(), forDate, now, signals, footer, maxCards: 10_000, cardThreshold: 0, client: new Map() as never });
    const d = digests.find((x) => x.tenantId === tenant)!.digest;
    const rows: Row[] = d.cards.map((c) => ({
      sym: c.stock.symbol, score: c.score, sev5: c.signals.some((s) => s.severity === 5),
      types4: new Set(c.signals.filter((s) => s.severity >= 4).map((s) => s.ruleId)).size,
    }));
    console.log(`\n=== ${forDate}: ${rows.length} stocks with window signals`);
    console.log(options.map(([n, f]) => `${n}: ${rows.filter(f).length}`).join(' | '));
    for (const r of rows.filter((r) => r.score >= 3 || r.sev5 || r.types4 >= 2)) {
      console.log(`${r.sym.padEnd(11)} ${r.score.toFixed(2)} sev5=${r.sev5 ? 'y' : 'n'} types>=4=${r.types4} | ${options.map(([n, f]) => `${n}:${f(r) ? 'IN' : '-'}`).join(' ')}`);
    }
  }
} finally { await db.$disconnect(); }
