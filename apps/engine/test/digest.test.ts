import { describe, expect, it } from 'vitest';
import { backfillSince, runBackfill } from '../src/backfill.ts';
import { loadDigestSettings } from '../src/config/settings.ts';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import { DigestJSON, DISCLAIMER, type DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml, widthProblems } from '../src/digest/email.ts';
import { LlmFatalError } from '../src/llm/types.ts';
import { recencyWeight, stockScore } from '../src/signals/score.ts';
import { SourceBlockedError } from '../src/sources/http.ts';

const NOW = new Date('2026-10-24T01:30:00Z'); // 07:00 IST
const DAY = 86_400_000;
const PDF = 'https://www.bseindia.com/xml-data/corpfiling/AttachHis/0123456789abcdef0123456789abcdef01234567.pdf';
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const sig = (symbol: string, severity: number, over: Partial<SignalRow> = {}): SignalRow => ({
  stock: { symbol, name: `${symbol} Limited` }, ruleId: 'demand_inflection', kind: 'qual', severity, text: `${symbol} says demand improved`,
  link: PDF, page: 3, quote: 'Rural demand improved sequentially in the quarter', detectedAt: NOW, ...over,
});
const footer = (over: Partial<DigestFooter> = {}): DigestFooter => ({
  discovered: 40, analysed: 30, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 46.52, capInr: 200, staleDays: 100, staleStocks: [], backlog: 0, skippedPrompts: [], ...over,
});
const settings = loadDigestSettings();

describe('stock score (spec §5)', () => {
  it('recency weight is 1.0 today, 0.5 at 7 days, 0 after', () => {
    expect([0, 3.5, 7, 7.01, -1].map(recencyWeight)).toEqual([1, 0.75, 0.5, 0, 0]);
  });
  it('score = Σ severity × recency weight of the top 3 types (D102)', () => {
    expect(stockScore([{ ruleId: 'a', severity: 3, detectedAt: NOW }, { ruleId: 'b', severity: 4, detectedAt: ago(7) }, { ruleId: 'c', severity: 5, detectedAt: ago(9) }], NOW)).toBe(5);
  });
});

describe('DigestJSON builder (B-16, D16)', () => {
  // S00..S24: a 7-day-old severity 5 (2.5, so all qualify) + a severity-2 tone_shift aged 7 − i/4 days (1.0 → 1.86): score rises with i;
  // LOW: 3 < 5; NEAR: 4.8 < 5 (D110 bar; it had a card under the old bar 4); SEV5: 2.5 < 5 but severity 5
  const signals = [
    ...Array.from({ length: 25 }, (_, i) => [sig(`S${String(i).padStart(2, '0')}`, 5, { detectedAt: ago(7) }), sig(`S${String(i).padStart(2, '0')}`, 2, { ruleId: 'tone_shift', detectedAt: ago(7 - i / 4) })]).flat(),
    sig('LOW', 3),
    sig('NEAR', 3), sig('NEAR', 2, { ruleId: 'tone_shift', detectedAt: ago(1.4) }),
    sig('SEV5', 5, { detectedAt: ago(7) }), // score 2.5 < 4, but severity 5
  ];
  const d = buildDigest({ forDate: '2026-10-24', now: NOW, signals, footer: footer(), ...settings });

  it('config: max_cards 20 as a ceiling, card_threshold 5 (D110), stale_days 100', () => {
    expect(settings).toEqual({ maxCards: 20, cardThreshold: 5, staleDays: 100 });
  });
  it('≤ 20 cards, by score desc; the rest of the qualifying stocks are one-line overflow rows, by score desc', () => {
    expect(d.cards).toHaveLength(20);
    const scores = d.cards.map((c) => c.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(d.cards[0]!.stock.symbol).toBe('S24');
    expect(d.overflow.map((o) => o.stock.symbol)).toEqual([...Array.from({ length: 5 }, (_, i) => `S${String(4 - i).padStart(2, '0')}`), 'SEV5']);
    const over = d.overflow.map((o) => o.score);
    expect(over).toEqual([...over].sort((a, b) => b - a));
    expect([...d.cards, ...d.overflow].some((c) => c.stock.symbol === 'LOW' || c.stock.symbol === 'NEAR')).toBe(false);
  });
  it('a card has ≤ 5 signals, strongest first, each with link and page', () => {
    for (const c of d.cards) {
      expect(c.signals.length).toBeLessThanOrEqual(5);
      expect(c.signals[0]!.severity).toBe(5);
      for (const s of c.signals) expect(s.link).toBe(PDF);
    }
  });
  it('is valid DigestJSON and carries no model quote (D38: only filing text)', () => {
    const withModel = buildDigest({ forDate: '2026-10-24', now: NOW, signals: [{ ...sig('X', 5), modelQuote: 'what the model said' } as SignalRow], footer: footer(), ...settings });
    expect(DigestJSON.parse(withModel)).toEqual(withModel);
    expect(JSON.stringify(withModel)).not.toContain('what the model said');
  });
});

describe('email HTML from DigestJSON (B-16, react-email)', () => {
  const failed = Array.from({ length: 7 }, (_, i) => ({ label: `S0${i} RESULTS filed 2026-10-2${i}`, url: `${PDF}?f=${i}`, error: `schema <${i}>` }));
  const needsOcr = Array.from({ length: 4 }, (_, i) => ({ label: `S1${i} ANNUAL_REPORT filed 2026-10-1${i}`, url: `${PDF}?o=${i}` }));
  const f = footer({ failed, needsOcr, backlog: 86, skippedPrompts: ['core/bad.yaml: YAML: <oops>'], sourcesUnreachable: ['discover: bse 503'], staleStocks: [{ symbol: 'OLD', lastPeriodEnd: '2026-03-31' }] });
  const signals = Array.from({ length: 25 }, (_, i) => [sig(`S${i}`, 5), sig(`S${i}`, 4, { ruleId: 'pat_surprise', kind: 'quant', page: null, quote: null, text: `PAT <up> ${i}` })]).flat();
  const d = buildDigest({ forDate: '2026-10-24', now: NOW, signals, footer: f, ...settings });
  let html = '';
  it('renders', async () => {
    html = await renderEmailHtml(d);
    expect(html).toMatch(/^<!DOCTYPE html/i);
  });
  it('passes the 600 px width check', () => {
    expect(widthProblems(html)).toEqual([]);
  });
  it('the width check catches a wide element and an unbreakable long word', () => {
    expect(widthProblems(html.replace('max-width:600px', 'max-width:700px'))).not.toEqual([]);
    expect(widthProblems(html.replace('<body', '<body><table width="640"><tr><td>x</td></tr></table'))).toEqual(expect.arrayContaining([expect.stringMatching(/640/)]));
    expect(widthProblems(html.replace('Coverage digest', `Coverage digest ${'x'.repeat(80)}`))).toEqual(expect.arrayContaining([expect.stringMatching(/long word/)]));
  });
  it('20 cards (D110 ceiling); every card has the disclaimer; signals link to the PDF page', () => {
    expect(html.match(/data-card="/g)).toHaveLength(20);
    expect(html.split(DISCLAIMER).length - 1).toBe(21); // 20 cards + footer (D9)
    expect(html).toContain(`href="${PDF}#page=3"`);
    expect(html).toContain('Rural demand improved sequentially in the quarter');
  });
  it('a card without a scenario says so', () => {
    expect(html).toContain('Scenarios: not generated');
  });
  it('escapes text', () => {
    expect(html).toContain('PAT &lt;up&gt; 1');
    expect(html).not.toContain('<up>');
  });
  it('footer lists every failed doc and every needs_ocr doc, with links and counts', () => {
    expect(html).toMatch(/Failed: 7\b/);
    for (const x of failed) expect(html).toContain(`href="${x.url.replace(/&/g, '&amp;')}"`);
    expect(html.match(/data-failed="/g)).toHaveLength(7);
    expect(html).toMatch(/needs OCR[^<]*: 4\b/i);
    expect(html.match(/data-ocr="/g)).toHaveLength(4);
  });
  it('footer: backlog, skipped prompts, unreachable sources, stale stocks, spend vs cap, disclaimer', () => {
    expect(html).toMatch(/Deferred to next run \(budget\): 86/);
    expect(html).toMatch(/Prompt files skipped: 1/);
    expect(html).toContain('core/bad.yaml: YAML: &lt;oops&gt;');
    expect(html).toContain('discover: bse 503');
    expect(html).toMatch(/OLD[^<]*2026-03-31/);
    expect(html).toMatch(/₹46\.52 of ₹200\.00/);
    expect(html).toContain('Not investment advice');
  });
  it('footer lists each transcript link letter that is "link only", with the reason (B-11b, D23)', async () => {
    const linkOnly = [{ label: 'LT TRANSCRIPT 2026-08-03', url: PDF, reason: 'no PDF URL on the company domain: https://investors.larsentoubro.com/Transcripts-Archives.aspx' }];
    const d = buildDigest({ forDate: '2026-10-24', now: NOW, signals: [], footer: footer({ linkOnly }), maxCards: 20, cardThreshold: 4 });
    const out = await renderEmailHtml(DigestJSON.parse(d));
    expect(out).toMatch(/Transcript link only: 1\b/);
    expect(out.match(/data-link-only="/g)).toHaveLength(1);
    expect(out).toContain('LT TRANSCRIPT 2026-08-03</a>: no PDF URL on the company domain');
  });
});

describe('ce backfill --quarters N (B-16)', () => {
  it('since = today (IST) − (N × 92 + 30) days, so the oldest quarter\'s results filing window is covered', () => {
    expect(backfillSince(NOW, 2).toISOString()).toBe('2026-03-23T18:30:00.000Z'); // 2026-03-24 00:00 IST
  });
  it('runs discover → fetch → extract → links → analyse → signals → digest, in order', async () => {
    const calls: string[] = [];
    const ok = async (name: string) => (calls.push(name), true);
    const r = await runBackfill({
      quarters: 2, now: NOW, log: () => {},
      discover: async (since) => (calls.push(`discover ${since.toISOString().slice(0, 10)}`), true),
      fetch: () => ok('fetch'), extract: () => ok('extract'), links: () => ok('links'), analyse: () => ok('analyse'), signals: () => ok('signals'), digest: () => ok('digest'),
    });
    expect(r).toBe(true);
    expect(calls).toEqual(['discover 2026-03-23', 'fetch', 'extract', 'links', 'analyse', 'signals', 'digest']);
  });
  // B-16d (D44): a stage that returns false had per-document failures (listed in the digest footer, R12); the backfill goes on.
  it('per-document failures do not stop the backfill; the stages that had them are named at the end', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const step = (name: string, ok: boolean) => async () => (calls.push(name), ok);
    const r = await runBackfill({
      quarters: 2, now: NOW, log: (m) => logs.push(m), discover: step('discover', true),
      fetch: step('fetch', false), extract: step('extract', false), links: step('links', true), analyse: step('analyse', true), signals: step('signals', true), digest: step('digest', true),
    });
    expect(r).toBe(true);
    expect(calls).toEqual(['discover', 'fetch', 'extract', 'links', 'analyse', 'signals', 'digest']);
    expect(logs.at(-1)).toBe('backfill: done; per-document failures in fetch, extract (listed in the digest footer)');
  });
  // B-16d (D44): stage-level errors are thrown (source blocked via trapBlocks, billing/auth/budget STOP); they end the backfill.
  it('a stage-level error (source blocked, billing STOP) stops the backfill and is rethrown', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const ok = async (name: string) => (calls.push(name), true);
    const blocked = new SourceBlockedError(403, 'https://www.bseindia.com/x.pdf', 'Access Denied', 'ref-1');
    await expect(
      runBackfill({
        quarters: 2, now: NOW, log: (m) => logs.push(m), discover: () => ok('discover'),
        fetch: async () => { calls.push('fetch'); throw blocked; },
        extract: () => ok('extract'), links: () => ok('links'), analyse: () => ok('analyse'), signals: () => ok('signals'), digest: () => ok('digest'),
      }),
    ).rejects.toBe(blocked);
    expect(calls).toEqual(['discover', 'fetch']);
    expect(logs.at(-1)).toBe('backfill: stopped at fetch: Access Denied');
    const fatal = new LlmFatalError('credit balance is too low');
    await expect(runBackfill({ quarters: 2, now: NOW, log: () => {}, discover: async () => true, fetch: async () => true, extract: async () => true, links: async () => true, analyse: async () => { throw fatal; }, signals: () => ok('signals!'), digest: () => ok('digest!') })).rejects.toBe(fatal);
    expect(calls).not.toContain('signals!');
  });
  it('a digest that fails its width check makes the backfill return false', async () => {
    const t = async () => true;
    expect(await runBackfill({ quarters: 1, now: NOW, log: () => {}, discover: t, fetch: t, extract: t, links: t, analyse: t, signals: t, digest: async () => false })).toBe(false);
  });
});

describe('merged signals on a card (D91)', () => {
  it('a signal kept for n > 1 filings says "(n filings)"; one filing says nothing', async () => {
    const d = buildDigest({ forDate: '2026-10-24', now: NOW, signals: [sig('IDFCFIRSTB', 4, { filings: 2 }), sig('IDFCFIRSTB', 3, { ruleId: 'tone_shift' })], footer: footer(), ...settings });
    expect(d.cards[0]!.signals.map((s) => s.filings)).toEqual([2, undefined]);
    const html = await renderEmailHtml(d);
    expect(html.match(/\(2 filings\)/g)).toHaveLength(1);
    expect(html).not.toContain('(1 filings)');
  });
});

describe('digest footer: the BSE budget (D92)', () => {
  it('shows BSE requests used today / the caps, and "BSE paused today (blocked)" after a 403', async () => {
    const base = { date: '2026-10-28', api: 7, apiCap: 12, www: 9, wwwCap: 40, paused: false };
    const html = await renderEmailHtml(buildDigest({ forDate: '2026-10-28', now: NOW, signals: [], footer: footer({ bse: base }), ...settings }));
    expect(html).toContain('BSE requests today (IST): api.bseindia.com 7 of 12 · www.bseindia.com 9 of 40');
    expect(html).not.toContain('BSE paused');
    const paused = await renderEmailHtml(buildDigest({ forDate: '2026-10-28', now: NOW, signals: [], footer: footer({ bse: { ...base, paused: true } }), ...settings }));
    expect(paused).toContain('BSE paused today (blocked)');
    // D113: with the time, the line says since when
    const since = await renderEmailHtml(buildDigest({ forDate: '2026-10-28', now: NOW, signals: [], footer: footer({ bse: { ...base, paused: true, pausedSince: '2026-10-28 05:30 IST (no response)' } }), ...settings }));
    expect(since).toContain('BSE paused since 2026-10-28 05:30 IST (no response)');
    expect(since).not.toContain('BSE paused today');
    const none = await renderEmailHtml(buildDigest({ forDate: '2026-10-28', now: NOW, signals: [], footer: footer(), ...settings }));
    expect(none).not.toContain('BSE requests today');
  });
});
