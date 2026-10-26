import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryAnalysisRepo, type ResultsSummary } from '../src/analyse/analyse.ts';
import type { SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt, loadPrompts } from '../src/llm/prompt.ts';
import { runAnalyse } from '../src/stages/analyse.ts';
import { MemoryAnalyseStageRepo } from '../src/stages/memory-analyse-repo.ts';
import { buildTenantDigests, coreWatchlist, loadTenantClients, loadTenants, readWatchlistIsins, resolveTenants } from '../src/tenants/tenants.ts';

// B-26: tenants share one core analysis per document (scope 'core'); each tenant's digest holds only its stocks.

const OUTPUT: ResultsSummary = { headline: 'h', drivers: [], guidance: 'none', red_flags: [], sector_metrics: [], qual_signals: [] };
const FOOTER: DigestFooter = {
  discovered: 0, analysed: 0, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 0, capInr: 200, staleDays: 120,
  staleStocks: [{ symbol: 'S01', lastPeriodEnd: null }, { symbol: 'S21', lastPeriodEnd: null }], backlog: 0, skippedPrompts: [],
};
const NOW = new Date('2026-10-26T02:00:00Z');
const isin = (n: number) => `INE${String(n).padStart(6, '0')}01`;
const sym = (n: number) => `S${String(n).padStart(2, '0')}`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-tenants-'));
  // A: stocks 1–15; B: 11–25 → 5 overlapping (11–15), 10 distinct each (1–10, 16–25); union 25 (D50).
  const csv = (ns: number[], order: 'a' | 'b') =>
    order === 'a'
      ? `bse_code,nse_symbol,isin,name,industry\n${ns.map((n) => `5${n},${sym(n)},${isin(n)},Stock ${n},Private Sector Bank`).join('\n')}\n`
      : `nse_symbol,bse_code,isin,name\n# a comment line\n${ns.map((n) => `${sym(n)},5${n},${isin(n)},Stock ${n}`).join('\n')}\n`;
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  writeFileSync(join(dir, 'a.csv'), csv(range(1, 15), 'a'));
  writeFileSync(join(dir, 'b.csv'), csv(range(11, 25), 'b'));
  writeFileSync(
    join(dir, 'tenants.yaml'),
    `tenants:\n  - id: analyst-bfsi-01\n    name: Analyst BFSI 01\n    watchlist: a.csv\n  - id: milind\n    name: Milind\n    watchlist: b.csv\n`,
  );
  return { dir, range };
}

describe('tenants (B-26)', () => {
  it('loads tenants.yaml; watchlists from either CSV column order (comment lines skipped)', () => {
    const { dir, range } = setup();
    const t = loadTenants(join(dir, 'tenants.yaml'));
    expect(t.map((x) => [x.id, x.delivery.email, x.formats])).toEqual([['analyst-bfsi-01', [], ['email_html']], ['milind', [], ['email_html']]]);
    expect(readWatchlistIsins(join(dir, 'a.csv'))).toHaveLength(15);
    expect(readWatchlistIsins(join(dir, 'b.csv'))).toEqual(range(11, 25).map(isin));
  });

  it('rejects a tenant id that collides with the core scope, and duplicate ids', () => {
    const { dir } = setup();
    writeFileSync(join(dir, 'bad.yaml'), 'tenants:\n  - { id: core, name: X, watchlist: a.csv }\n');
    expect(() => loadTenants(join(dir, 'bad.yaml'))).toThrow(/core/);
    writeFileSync(join(dir, 'dup.yaml'), 'tenants:\n  - { id: a, name: X, watchlist: a.csv }\n  - { id: a, name: Y, watchlist: b.csv }\n');
    expect(() => loadTenants(join(dir, 'dup.yaml'))).toThrow(/duplicate/);
  });

  it('2 tenants with 5 overlapping + 10 distinct stocks each: core analyses run = 25 (the union), not 30; all scope core', async () => {
    const { dir } = setup();
    const stocks = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, isin: isin(i + 1), nseSymbol: sym(i + 1), bseCode: `5${i + 1}` }));
    const { tenants, missing } = resolveTenants(loadTenants(join(dir, 'tenants.yaml')), stocks);
    expect(missing).toEqual([]);
    expect(tenants.map((t) => t.stockIds.length)).toEqual([15, 15]);
    const core = coreWatchlist(tenants);
    expect(core.size).toBe(25);

    // Discovery covers the core watchlist once: one RESULTS filing per stock, whichever tenants follow it.
    const repo = new MemoryAnalyseStageRepo();
    for (const id of core) repo.add({ sha256: id.toString(16).padStart(64, '0'), docType: 'RESULTS', stock: { name: `Stock ${id}`, nseSymbol: sym(id) }, pages: ['p1'] });
    const llm = new FakeLLMClient(() => OUTPUT);
    const analyses = new MemoryAnalysisRepo();
    const r = await runAnalyse({ prompts: [loadPrompt('results_summary')], llm, repo, analyses, log: () => {} });
    expect(llm.calls).toBe(25);
    expect(analyses.rows).toHaveLength(25);
    expect(analyses.rows.every((a) => a.scope === 'core')).toBe(true);
    expect(r.ok).toBe(true);
    // A second tenant pass over the same files is all cache.
    await runAnalyse({ prompts: [loadPrompt('results_summary')], llm, repo, analyses, log: () => {} });
    expect(llm.calls).toBe(25);
  });

  it("each tenant's digest contains only its stocks", () => {
    const { dir, range } = setup();
    const stocks = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, isin: isin(i + 1), nseSymbol: sym(i + 1), bseCode: `5${i + 1}` }));
    const { tenants } = resolveTenants(loadTenants(join(dir, 'tenants.yaml')), stocks);
    const signals: SignalRow[] = stocks.map((s) => ({
      stock: { symbol: s.nseSymbol, name: `Stock ${s.id}` }, ruleId: 'pat_surprise', kind: 'quant', severity: 5, text: 'PAT up', link: '', page: null, quote: null, detectedAt: new Date(NOW.getTime() - 3_600_000),
    }));
    const out = buildTenantDigests({ tenants, stocks, forDate: '2026-10-26', now: NOW, signals, footer: FOOTER, maxCards: 50, cardThreshold: 0 });
    const symbols = (id: string) => {
      const d = out.find((x) => x.tenantId === id)!.digest;
      return [...d.cards.map((c) => c.stock.symbol), ...d.overflow.map((o) => o.stock.symbol)].sort();
    };
    expect(symbols('analyst-bfsi-01')).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(sym));
    expect(symbols('milind')).toEqual(range(11, 25).map(sym));
    // Stale-stock footer lines are per tenant too.
    expect(out.map((x) => [x.tenantId, x.digest.footer.staleStocks.map((s) => s.symbol)])).toEqual([['analyst-bfsi-01', ['S01']], ['milind', ['S21']]]);
  });

  it('a watchlist ISIN with no stock row is reported missing, not dropped silently', () => {
    const { dir } = setup();
    const stocks = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, isin: isin(i + 1), nseSymbol: sym(i + 1), bseCode: `5${i + 1}` }));
    const { missing } = resolveTenants(loadTenants(join(dir, 'tenants.yaml')), stocks);
    expect(missing).toEqual([{ tenantId: 'milind', isin: isin(25) }]);
  });

  it('config/tenants.yaml: analyst-bfsi-01 (top-50 BFSI) and milind (config/watchlist.csv)', () => {
    const t = loadTenants();
    expect(t.map((x) => [x.id, x.watchlist])).toEqual([['analyst-bfsi-01', 'config/watchlists/analyst-bfsi-01-top50.csv'], ['milind', 'config/watchlist.csv']]);
    expect(t.flatMap((x) => x.delivery.email)).toEqual([]); // addresses are personal data: .env, never the repo
    expect(readWatchlistIsins(t[0]!.watchlistPath)).toHaveLength(50);
    expect(readWatchlistIsins(t[1]!.watchlistPath)).toHaveLength(20);
  });

  it('config/tenants.yaml activates the BFSI checklists v3 for analyst-bfsi-01 only (D69); milind has none', () => {
    const active = loadTenantClients(loadTenants(), loadPrompts());
    expect((active.get('analyst-bfsi-01') ?? []).map((c) => `${c.id}@${c.version}`)).toEqual(['bfsi_checklist_results@3', 'bfsi_checklist_transcript@3']);
    expect(active.get('milind') ?? []).toEqual([]);
  });
});
