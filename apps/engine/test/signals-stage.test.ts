import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { MetricRow } from '../src/metrics/repo.ts';
import { loadSignalsConfig } from '../src/signals/pat-surprise.ts';
import { runSignals } from '../src/stages/signals.ts';
import { MemorySignalsRepo } from '../src/stages/memory-signals-repo.ts';

const cfg = loadSignalsConfig(); // pat_surprise +25 % / −20 %
const PAGES = [
  'Hindustan Unilever Limited\nOutcome of Board Meeting',
  'Underlying volume growth of 4%.\nWe expect demand   to recover gradually in rural markets,\nsupported by good monsoon.',
];
const QUAL = [
  { type: 'demand_inflection', direction: 'positive', severity: 3, summary: 'rural demand recovering', evidence_page: 2, evidence_quote: 'We expect demand to recover gradually in rural markets, supported by good monsoon.' },
  { type: 'guidance_up', direction: 'positive', severity: 4, summary: 'made up', evidence_page: 2, evidence_quote: 'We raise our margin guidance to 25% for the full year.' },
];
const pat = (stockId: number, periodEnd: string, value: number, method: MetricRow['method'] = 'xbrl'): MetricRow => ({
  stockId, periodEnd: new Date(`${periodEnd}T00:00:00Z`), metricName: 'pat_owners', value, unit: 'INR', sourceDocId: null, method,
});

function setup() {
  const repo = new MemorySignalsRepo();
  repo.stocks.push({ id: 1, label: 'HINDUNILVR' }, { id: 2, label: 'TCS' });
  repo.analyses.push({ analysisId: 10, stockId: 1, docId: 100, docSha256: 'aa', url: 'https://x/hul.pdf', output: { headline: 'Volumes up 4 %', qual_signals: QUAL }, pages: PAGES });
  repo.metrics.push(pat(1, '2026-09-30', 1500e7), pat(1, '2025-09-30', 1000e7)); // +50 % YoY from XBRL → fires
  repo.links.set(1, { docId: 100, url: 'https://x/hul.pdf' });
  return repo;
}

describe('signals stage (B-16c)', () => {
  it('qual signals only through the D37/D38 evidence matcher; quant only from XBRL; re-run inserts 0 duplicates', async () => {
    const repo = setup();
    const r1 = await runSignals({ repo, config: cfg, log: () => {} });
    expect([r1.nIn, r1.inserted, r1.qual, r1.quant, r1.droppedQual]).toEqual([2, 2, 1, 1, 1]);
    expect(repo.rows.map((s) => [s.stockId, s.ruleId, s.kind, s.severity])).toEqual([
      [1, 'demand_inflection', 'qual', 3],
      [1, 'pat_surprise', 'quant', 4],
    ]);
    expect(repo.rows[0]!.evidence).toMatchObject({ doc_id: 100, url: 'https://x/hul.pdf', page: 2 });
    expect(repo.rows[1]!.payload).toMatchObject({ growth: 0.5, periodEnd: '2026-09-30', prevPeriodEnd: '2025-09-30' });
    expect(repo.jobRuns[0]).toMatchObject({ stage: 'signals', ok: true, nIn: 2, nOut: 2 });

    const r2 = await runSignals({ repo, config: cfg, log: () => {} });
    expect([r2.inserted, r2.qual, r2.quant]).toEqual([0, 1, 1]);
    expect(repo.rows).toHaveLength(2);
  });

  it('an LLM-supplied number never creates a quant signal (D5)', async () => {
    const repo = new MemorySignalsRepo();
    repo.stocks.push({ id: 1, label: 'HINDUNILVR' });
    // The model claims PAT tripled, in its output and as an llm-method metric row; XBRL shows +5 %.
    repo.analyses.push({ analysisId: 11, stockId: 1, docId: 101, docSha256: 'bb', url: 'https://x/a.pdf', output: { headline: 'PAT up 200 %', pat_owners: 3000e7, pat_growth: 2, qual_signals: [] }, pages: PAGES });
    repo.metrics.push(pat(1, '2026-09-30', 1050e7), pat(1, '2025-09-30', 1000e7), pat(1, '2026-12-31', 3150e7, 'llm'));
    const r = await runSignals({ repo, config: cfg, log: () => {} });
    expect([r.quant, r.inserted]).toEqual([0, 0]);
    expect(repo.rows.filter((s) => s.kind === 'quant')).toEqual([]);
  });

  it('an analysis whose qual_signals fail the core schema adds no qual signal', async () => {
    const repo = new MemorySignalsRepo();
    repo.stocks.push({ id: 1, label: 'HINDUNILVR' });
    repo.analyses.push({ analysisId: 12, stockId: 1, docId: 102, docSha256: 'cc', url: 'https://x/b.pdf', output: { qual_signals: [{ type: 'made_up_type', evidence_page: 2 }] }, pages: PAGES });
    const logs: string[] = [];
    const r = await runSignals({ repo, config: cfg, log: (m) => logs.push(m) });
    expect([r.qual, r.inserted]).toEqual([0, 0]);
    expect(logs.some((l) => /analysis 12: qual_signals invalid/.test(l))).toBe(true);
  });
  // B-16d (D44): the qual key is stock:qual:<doc sha256>:<type>:<sha1 of the normalised quote>, not the analysis id.
  it('a prompt version bump that cites the same quote does not raise the qual signal again', async () => {
    const repo = setup();
    await runSignals({ repo, config: cfg, log: () => {} });
    const sha1 = createHash('sha1').update('weexpectdemandtorecovergraduallyinruralmarkets,supportedbygoodmonsoon.').digest('hex');
    expect(repo.rows[0]!.dedupeKey).toBe(`1:qual:aa:demand_inflection:${sha1}`);
    // results_summary v3 on the same bytes: same quote with other case/whitespace, plus one new quote.
    const again = { ...QUAL[0]!, severity: 4, summary: 'rural recovery', evidence_quote: 'We expect demand to recover gradually in RURAL markets,  supported by good monsoon.' };
    const fresh = { ...QUAL[0]!, type: 'tone_shift', evidence_quote: 'Underlying volume growth of 4%.' };
    repo.analyses.splice(0, 1, { analysisId: 20, stockId: 1, docId: 100, docSha256: 'aa', url: 'https://x/hul.pdf', output: { headline: 'v3', qual_signals: [again, fresh] }, pages: PAGES });
    const r = await runSignals({ repo, config: cfg, log: () => {} });
    expect([r.qual, r.inserted]).toEqual([2, 1]);
    expect(repo.rows.filter((x) => x.kind === 'qual').map((x) => x.ruleId)).toEqual(['demand_inflection', 'tone_shift']);
  });
});

describe('signals stage: same fact from two filings is merged before scoring (D91)', () => {
  it('marks the duplicate dup_of the kept row, counts the merge, and a re-run changes nothing', async () => {
    const repo = new MemorySignalsRepo();
    const q = 'while we said 170 to 180 basis points in the previous earnings call, we feel now we could land up more with 150 to 160 basis points on credit cost.';
    const base = { stockId: 1, ruleId: 'guidance_up', severity: 4, page: 10, quote: q, docType: 'TRANSCRIPT' };
    repo.qual.push(
      { ...base, id: 144, docId: 1356, filedAt: new Date('2026-07-31T08:13:45Z'), dupOfId: null },
      { ...base, id: 158, docId: 1357, filedAt: new Date('2026-07-31T07:37:08Z'), dupOfId: null },
      { ...base, id: 200, docId: 1357, page: 3, quote: 'other words entirely', filedAt: new Date('2026-07-31T07:37:08Z'), dupOfId: null },
    );
    const r1 = await runSignals({ repo, config: cfg, log: () => {} });
    expect([r1.merged, r1.mergedStocks]).toEqual([1, { 1: 1 }]);
    expect(repo.qual.map((r) => [r.id, r.dupOfId])).toEqual([[144, 158], [158, null], [200, null]]);
    const r2 = await runSignals({ repo, config: cfg, log: () => {} });
    expect(r2.merged).toBe(0);
  });
});
