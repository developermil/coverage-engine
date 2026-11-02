import { describe, expect, it } from 'vitest';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml, renderShortEmailHtml } from '../src/digest/email.ts';
import { signalLabel } from '../src/digest/labels.ts';
import { loadSignalsConfig } from '../src/signals/pat-surprise.ts';
import { softCap, softLabel, SOFT_SEVERITY_CAP } from '../src/signals/qual.ts';
import { stockScore } from '../src/signals/score.ts';
import { MemorySignalsRepo } from '../src/stages/memory-signals-repo.ts';
import { runSignals } from '../src/stages/signals.ts';

// D121 (S47): the 2 Nov guidance_up / tone_shift quotes D118 R-G / R-T would have retired now stay, soft-labelled and capped at 2
const OUTLOOK = ["we'll still expand absolute EBITDA", '2.5 bps would give you something slightly more than 700 crores', 'we would look at recouping the drop ... over the next 2 quarters', 'we can operate the bank at 55% cost-income ratio'];
const COMMENT = ['Pursuant to the settlement agreement, the proceedings against the Bank in ... ADGM', 'estimated an additional benefit of 1%, including statutory benefits', 'some uptick in deposit rates is likely in the second half'];

describe('D121: soft labels for loose guidance_up / tone_shift', () => {
  it.each(OUTLOOK)('guidance_up without raise wording is "Outlook", severity <= 2: %s', (quote) => {
    expect(softLabel('guidance_up', quote)?.label).toBe('Outlook');
    const c = softCap({ type: 'guidance_up', severity: 4, evidence_quote: quote });
    expect(c.severity).toBeLessThanOrEqual(SOFT_SEVERITY_CAP);
    expect(c.soft).toMatchObject({ label: 'Outlook', modelSeverity: 4 });
  });
  it.each(COMMENT)('tone_shift without change wording is "Mgmt comment", severity <= 2: %s', (quote) => {
    expect(softLabel('tone_shift', quote)?.label).toBe('Mgmt comment');
    expect(softCap({ type: 'tone_shift', severity: 3, evidence_quote: quote }).severity).toBe(2);
  });
  it('raise / change wording keeps the full label and severity', () => {
    expect(softCap({ type: 'guidance_up', severity: 4, evidence_quote: 'we have raised our guidance for loan growth to 18% for FY27' })).toEqual({ severity: 4, soft: null });
    expect(softCap({ type: 'tone_shift', severity: 3, evidence_quote: 'we are more confident than last quarter on asset quality' })).toEqual({ severity: 3, soft: null });
  });
  it('a severity of 1 is not raised; other types are never soft', () => {
    expect(softCap({ type: 'guidance_up', severity: 1, evidence_quote: OUTLOOK[0]! }).severity).toBe(1);
    expect(softLabel('demand_inflection', OUTLOOK[0]!)).toBeNull();
    expect(softLabel('guidance_down', OUTLOOK[0]!)).toBeNull();
  });
});

describe('D121: the signals stage stores the cap and keeps the model severity', () => {
  const PAGES = ['Kotak Mahindra Bank Limited', 'We can operate the bank at 55% cost-income ratio over the medium term.\nWe have raised our guidance for loan growth to 18% for FY27.'];
  const QUAL = [
    { type: 'guidance_up', direction: 'positive', severity: 4, summary: 'cost-income', evidence_page: 2, evidence_quote: 'We can operate the bank at 55% cost-income ratio over the medium term.' },
    { type: 'guidance_up', direction: 'positive', severity: 4, summary: 'loan growth', evidence_page: 2, evidence_quote: 'We have raised our guidance for loan growth to 18% for FY27.' },
  ];
  const setup = () => {
    const repo = new MemorySignalsRepo();
    repo.stocks.push({ id: 1, label: 'KOTAKBANK' });
    repo.analyses.push({ analysisId: 10, stockId: 1, docId: 100, docSha256: 'aa', url: 'https://x/k.pdf', output: { qual_signals: QUAL }, pages: PAGES });
    return repo;
  };

  it('soft row: severity and score 2, payload soft_label / model_severity / soft_reason; full row untouched', async () => {
    const repo = setup();
    const r = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    expect(r.softCapped).toEqual({ guidance_up: 1 });
    expect(repo.rows.map((s) => [s.severity, s.score, s.payload.soft_label ?? null, s.payload.model_severity ?? null])).toEqual([[2, 2, 'Outlook', 4], [4, 4, null, null]]);
    expect(String(repo.rows[0]!.payload.soft_reason)).toMatch(/^S-G/);
  });

  it('a row stored before D121 is capped on the next run (and restored if the rule goes)', async () => {
    const repo = setup();
    await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    const row = repo.rows[0]!;
    Object.assign(row, { severity: 4, score: 4, payload: { text: row.payload.text, analysis_id: 10 } }); // as stored by S46
    const r = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    expect(r.inserted).toBe(0);
    expect(r.softSynced).toBe(1);
    expect([row.severity, row.score, row.payload.soft_label, row.payload.model_severity]).toEqual([2, 2, 'Outlook', 4]);
    const again = await runSignals({ repo, config: loadSignalsConfig(), log: () => {} });
    expect(again.softSynced).toBe(0);
  });
});

describe('D121: the digest shows the soft label and scores the cap', () => {
  const NOW = new Date('2026-11-02T02:00:00Z');
  const footer: DigestFooter = {
    discovered: 1, analysed: 1, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 0, capInr: 200, staleDays: 100, staleStocks: [], backlog: 0, skippedPrompts: [], linkOnly: [],
    bse: { date: '2026-11-02', api: 0, apiCap: 300, www: 0, wwwCap: 60, paused: false },
  };
  const sig = (severity: number, over: Partial<SignalRow> = {}): SignalRow => ({
    stock: { symbol: 'PAYTM', name: 'One 97' }, ruleId: 'guidance_up', kind: 'qual', severity, text: 'positive: x', link: 'https://x/p.pdf', page: 3, quote: 'q', detectedAt: NOW, ...over,
  });

  it('label text', () => {
    expect(signalLabel({ ruleId: 'guidance_up', text: 'x', soft: 'Outlook' })).toBe('Outlook');
    expect(signalLabel({ ruleId: 'tone_shift', text: 'x', soft: 'Mgmt comment' })).toBe('Mgmt comment');
    expect(signalLabel({ ruleId: 'guidance_up', text: 'x' })).toBe('Guidance raised');
  });

  it('HTML / short email (and so the PDF) say "Outlook" / "Mgmt comment", not "Guidance raised" / "Management tone shift"', async () => {
    const d = buildDigest({ forDate: '2026-11-02', now: NOW, footer, maxCards: 20, cardThreshold: 0, signals: [
      sig(2, { soft: 'Outlook' }), sig(2, { ruleId: 'tone_shift', soft: 'Mgmt comment' }), sig(3, { ruleId: 'demand_inflection' }),
    ] });
    expect(d.cards[0]!.signals.map((s) => s.soft ?? null)).toEqual([null, 'Outlook', 'Mgmt comment']);
    const full = await renderEmailHtml(d, { audience: 'analyst', stocks: 50 });
    expect(full).toContain('Outlook');
    expect(full).toContain('Mgmt comment');
    expect(full).not.toContain('Guidance raised');
    expect(full).not.toContain('Management tone shift');
    // the short email (D111) names only each card's top signal
    const top = buildDigest({ forDate: '2026-11-02', now: NOW, footer, maxCards: 20, cardThreshold: 0, signals: [sig(2, { soft: 'Outlook' }), sig(2, { stock: { symbol: 'IDFC', name: 'IDFC' }, ruleId: 'tone_shift', soft: 'Mgmt comment' })] });
    const short = await renderShortEmailHtml(top, { audience: 'analyst', stocks: 50 });
    expect(short).toContain('Outlook');
    expect(short).toContain('Mgmt comment');
    expect(short).not.toContain('Guidance raised');
    expect(short).not.toContain('Management tone shift');
  });

  it('an overflow row topped by a soft signal says "Outlook"', async () => {
    const d = buildDigest({ forDate: '2026-11-02', now: NOW, footer, maxCards: 0, cardThreshold: 0, signals: [sig(2, { soft: 'Outlook' })] });
    expect(d.overflow[0]!.soft).toBe('Outlook');
    const html = await renderEmailHtml(d, { audience: 'analyst', stocks: 50 });
    expect(html).toContain('Outlook');
    expect(html).not.toContain('Guidance raised');
  });

  it('two soft signals (2 + 2) stay under the bar of 5', () => {
    expect(stockScore([sig(2), { ...sig(2), ruleId: 'tone_shift' }], NOW)).toBe(4);
  });
});
