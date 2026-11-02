// D104 check (S38): a tenant's cards and overflow for IST dates, with the filed date (IST) of each card's top 3 signals and the
// count of card/overflow signals resting on a filing older than 7 days (must be 0). Read only: 0 LLM, 0 requests, 0 rows written.
//   node apps/engine/scripts/digest-cards.ts <db> <tenant> <YYYY-MM-DD>...
import { createDb, loadEnv } from '@ce/db';
import { loadDigestSettings } from '../src/config/settings.ts';
import { loadDigestData } from '../src/digest/prisma-repo.ts';
import { PrismaTenantRepo } from '../src/tenants/prisma-repo.ts';
import { rankForCards, signalTime } from '../src/signals/score.ts';
import { buildTenantDigests, loadTenants, readWatchlistIsins } from '../src/tenants/tenants.ts';
import { loadPromptRegistry, promptDocInfo } from '../src/llm/prompt.ts';

const [dbName, tenant, ...dates] = process.argv.slice(2);
if (!dbName || !tenant || !dates.length || !dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) throw new Error('usage: digest-cards.ts <db> <tenant> <YYYY-MM-DD>...');
loadEnv();
const url = new URL(process.env.DATABASE_URL ?? '');
url.pathname = `/${dbName}`;
process.env.DATABASE_URL = url.href; // credentials stay in .env and are never printed
const db = createDb();
const ymd = (d: Date) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
try {
  for (const forDate of dates) {
    const now = new Date(`${forDate}T07:30:00+05:30`);
    const ds = loadDigestSettings();
    const { signals, footer } = await loadDigestData(db, { forDate, now, capInr: 200, skippedPrompts: [], staleDays: ds.staleDays, ...promptDocInfo(loadPromptRegistry().prompts) });
    const tenantRepo = new PrismaTenantRepo(db);
    const tenants = await tenantRepo.load();
    const specs = loadTenants();
    const isins = new Map(specs.map((t) => [t.id, readWatchlistIsins(t.watchlistPath)]));
    const digests = buildTenantDigests({ tenants: tenants.map((t) => ({ ...t, isins: isins.get(t.id) })), stocks: await tenantRepo.stocks(), forDate, now, signals, footer, ...ds, client: new Map() as never });
    const d = digests.find((x) => x.tenantId === tenant)!.digest;
    const ranked = new Map(rankForCards(signals, now, 0).map((r) => [r.sigs[0]!.stock.symbol, r.sigs]));
    const cutoff = now.getTime() - 7 * 86_400_000;
    let old = 0;
    console.log(`\n=== ${forDate}: cards=${d.cards.length} overflow=${d.overflow.length} (window signals ${signals.length}, no filed_at ${signals.filter((s) => !s.filedAt).length})`);
    for (const [i, c] of d.cards.entries()) {
      const top = c.signals.slice(0, 3).map((s) => `${s.ruleId} ${s.severity} (filed ${s.filedAt ? ymd(new Date(s.filedAt)) : 'none→det ' + ymd(new Date(s.detectedAt))})`);
      old += c.signals.filter((s) => new Date(s.filedAt ?? s.detectedAt).getTime() < cutoff).length;
      console.log(`${i + 1}. ${c.stock.symbol} ${c.score}: ${top.join(', ')}`);
    }
    for (const o of d.overflow) {
      const sigs = ranked.get(o.stock.symbol) ?? [];
      old += sigs.filter((s) => signalTime(s).getTime() < cutoff).length;
      console.log(`   overflow ${o.stock.symbol} ${o.score}: newest filed ${sigs.length ? ymd(new Date(Math.max(...sigs.map((s) => signalTime(s).getTime())))) : '?'}; oldest filed ${sigs.length ? ymd(new Date(Math.min(...sigs.map((s) => signalTime(s).getTime())))) : '?'}`);
    }
    console.log(`rows resting on a filing older than 7 days (signals on cards + overflow stocks): ${old}`);
  }
} finally { await db.$disconnect(); }
