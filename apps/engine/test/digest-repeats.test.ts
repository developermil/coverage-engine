import { describe, expect, it } from 'vitest';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml, renderShortEmailHtml } from '../src/digest/email.ts';
import { printHtml } from '../src/digest/pdf.ts';
import { digestRow } from '../src/digest/record.ts';
import { markRepeats, previousDigests, scoringSignals } from '../src/digest/repeats.ts';

// D119: a card is NEW when a signal that counts toward its score was filed on or after the tenant's previous sent digest,
// or its score rose since that digest; else it is a REPEAT and collapses to one line after the full cards.
const NOW = new Date('2026-11-02T02:00:00Z'); // 07:30 IST Mon 2 Nov
const PREV_SENT = new Date('2026-11-01T02:40:00Z'); // Sun 1 Nov 08:10 IST
const PDF = 'https://nsearchives.nseindia.com/corporate/X_01112026.pdf';
const sig = (symbol: string, ruleId: string, severity: number, filedAt: Date, over: Partial<SignalRow> = {}): SignalRow => ({
  stock: { symbol, name: `${symbol} Limited` }, ruleId, kind: 'qual', severity, text: `${symbol} ${ruleId}`, link: PDF, page: 4,
  quote: 'QUOTE-TEXT demand improved', detectedAt: NOW, filedAt, ...over,
});
const footer: DigestFooter = {
  discovered: 10, analysed: 5, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 1, capInr: 200, staleDays: 100, staleStocks: [], backlog: 0, skippedPrompts: [],
};
const OLD = new Date('2026-10-31T06:00:00Z'); // filed before the previous digest
const FRESH = new Date('2026-11-01T12:00:00Z'); // filed after it
const signals = [
  sig('NEWCO', 'guidance_up', 5, FRESH), sig('NEWCO', 'tone_shift', 3, OLD),
  sig('OLDCO', 'auditor_flag', 5, OLD), sig('OLDCO', 'capex_cycle', 3, OLD),
];
const digest = () => buildDigest({ forDate: '2026-11-02', now: NOW, signals, footer, maxCards: 20, cardThreshold: 5 });
const prevOf = (cards: { symbol: string; score: number; firstShown?: string | null }[] | null) => ({ date: '2026-11-01', sentAt: PREV_SENT, cards });

describe('D119 classification', () => {
  it('scoring signals: the strongest of each type, at most 3 (D102)', () => {
    const c = buildDigest({ forDate: '2026-11-02', now: NOW, footer, maxCards: 20, cardThreshold: 1, signals: [
      sig('A', 'r1', 5, OLD), sig('A', 'r1', 4, FRESH), sig('A', 'r2', 3, OLD), sig('A', 'r3', 2, OLD), sig('A', 'r4', 1, FRESH),
    ] }).cards[0]!;
    expect(scoringSignals(c).map((s) => `${s.ruleId}/${s.severity}`)).toEqual(['r1/5', 'r2/3', 'r3/2']);
    // the fresh r1 (sev 4) and r4 do not count toward the score, so the card is a repeat
    expect(markRepeats({ ...digest(), cards: [c] }, prevOf([{ symbol: 'A', score: 99 }])).cards[0]!.seen).toBe('repeat');
  });

  it('a counting signal filed after the previous sent digest → NEW; all filed before → REPEAT', () => {
    const prevScores = digest().cards.map((c) => ({ symbol: c.stock.symbol, score: c.score + 1, firstShown: '2026-10-30' }));
    const d = markRepeats(digest(), prevOf(prevScores));
    const by = Object.fromEntries(d.cards.map((c) => [c.stock.symbol, c]));
    expect(by.NEWCO!.seen).toBe('new');
    expect(by.NEWCO!.firstShown).toBe('2026-11-02');
    expect(by.OLDCO!.seen).toBe('repeat');
    expect(by.OLDCO!.firstShown).toBe('2026-10-30');
  });

  it('a card whose score rose since the last digest is NEW, even with only old filings', () => {
    const old = digest().cards.find((c) => c.stock.symbol === 'OLDCO')!;
    const d = markRepeats(digest(), prevOf([{ symbol: 'OLDCO', score: old.score - 0.5 }, { symbol: 'NEWCO', score: 1 }]));
    expect(d.cards.find((c) => c.stock.symbol === 'OLDCO')!.seen).toBe('new');
    // same score → repeat; a card that was not on the previous digest at all → new (its score rose from nothing)
    expect(markRepeats(digest(), prevOf([{ symbol: 'OLDCO', score: old.score }])).cards.find((c) => c.stock.symbol === 'OLDCO')!.seen).toBe('repeat');
    expect(markRepeats(digest(), prevOf([])).cards.find((c) => c.stock.symbol === 'OLDCO')!.seen).toBe('new');
  });

  it('no previous sent digest: the cutoff is the digest date IST day start; no score history', () => {
    const d = markRepeats(digest(), null);
    const by = Object.fromEntries(d.cards.map((c) => [c.stock.symbol, c]));
    expect(by.NEWCO!.seen).toBe('repeat'); // filed Sun 1 Nov 17:30 IST, before Mon 2 Nov 00:00 IST
    expect(by.OLDCO!.firstShown).toBeNull();
    const today = markRepeats(buildDigest({ forDate: '2026-11-02', now: NOW, footer, maxCards: 20, cardThreshold: 5,
      signals: [sig('T', 'guidance_up', 5, new Date('2026-11-01T18:30:00Z'))] }), null); // 00:00 IST exactly
    expect(today.cards[0]!.seen).toBe('new');
  });

  it('a previous digest row without a card list (before D119) uses filing times only', () => {
    const d = markRepeats(digest(), prevOf(null));
    expect(d.cards.map((c) => `${c.stock.symbol}:${c.seen}`).sort()).toEqual(['NEWCO:new', 'OLDCO:repeat']);
    expect(d.cards.find((c) => c.stock.symbol === 'OLDCO')!.firstShown).toBeNull();
  });

  it('no card is dropped and the order is kept', () => {
    const d = markRepeats(digest(), prevOf(null));
    expect(d.cards.map((c) => c.stock.symbol)).toEqual(digest().cards.map((c) => c.stock.symbol));
  });
});

describe('D119 previous digest per tenant (tenant isolation)', () => {
  const row = (forDate: string, sentEmailAt: Date | null, tenants: Record<string, unknown>) => ({ forDate: new Date(`${forDate}T00:00:00Z`), sentEmailAt, footer: { tenants } });
  const rows = [
    row('2026-11-02', null, { a: { cards: 1 } }), // today, not sent yet: ignored
    row('2026-11-01', PREV_SENT, { a: { cards: 1, list: [{ symbol: 'OLDCO', score: 7, firstShown: '2026-10-31' }] } }),
    row('2026-10-31', new Date('2026-10-31T02:40:00Z'), { a: { cards: 0, list: [] }, b: { cards: 1, list: [{ symbol: 'OLDCO', score: 2 }] } }),
    row('2026-10-30', null, { c: { cards: 1, list: [] } }), // never sent: not a previous digest
  ];
  it('each tenant gets its own latest sent digest before the date; one without any gets none', () => {
    const prev = previousDigests(rows, '2026-11-02');
    expect(prev.get('a')).toEqual({ date: '2026-11-01', sentAt: PREV_SENT, cards: [{ symbol: 'OLDCO', score: 7, firstShown: '2026-10-31' }] });
    expect(prev.get('b')).toEqual({ date: '2026-10-31', sentAt: new Date('2026-10-31T02:40:00Z'), cards: [{ symbol: 'OLDCO', score: 2 }] });
    expect(prev.has('c')).toBe(false);
  });
  it('tenant b\'s lower score makes OLDCO new for b while a sees a repeat', () => {
    const prev = previousDigests(rows, '2026-11-02');
    const old = (t: string) => markRepeats(digest(), prev.get(t) ?? null).cards.find((c) => c.stock.symbol === 'OLDCO')!.seen;
    expect(old('a')).toBe('repeat');
    expect(old('b')).toBe('new');
  });
  it('a row before D119 (counts only) gives no card list', () => {
    expect(previousDigests([row('2026-11-01', PREV_SENT, { a: { cards: 3 } })], '2026-11-02').get('a')).toEqual({ date: '2026-11-01', sentAt: PREV_SENT, cards: null });
  });
  it('the digest row keeps each tenant\'s card list for the next day', () => {
    const d = markRepeats(digest(), prevOf([{ symbol: 'OLDCO', score: 99, firstShown: '2026-10-30' }]));
    const r = digestRow([{ tenantId: 'a', digest: d }], footer);
    expect(r.footer.tenants.a!.list).toEqual(d.cards.map((c) => ({ symbol: c.stock.symbol, score: c.score, firstShown: c.firstShown ?? null, types: scoringSignals(c).map((s) => s.ruleId) })));
  });
});

describe('D119 rendering: NEW full with a tag, REPEAT one line after the full cards', () => {
  const d = markRepeats(digest(), prevOf([{ symbol: 'OLDCO', score: 99, firstShown: '2026-10-30' }, { symbol: 'NEWCO', score: 99 }]));
  const repeatLine = /data-repeat="OLDCO"[^>]*>[^<]*OLDCO[\s\S]*?score [\d.]+ \(bar 5\)[\s\S]*?Auditor flag, Capex cycle[\s\S]*?first shown Fri 30 Oct/;
  it('full HTML (and the PDF made from it)', async () => {
    for (const html of [await renderEmailHtml(d, { audience: 'analyst', bar: 5 }), printHtml(await renderEmailHtml(d, { audience: 'analyst', bar: 5 }))]) {
      expect(html).toContain('data-card="NEWCO"');
      expect(html).not.toContain('data-card="OLDCO"');
      expect(html).toMatch(/NEWCO · NEWCO Limited · score [^<]*<\/h3>|New today/);
      expect(html.match(/New today/g)).toHaveLength(1);
      expect(html).toMatch(repeatLine);
      expect(html.indexOf('data-card="NEWCO"')).toBeLessThan(html.indexOf('data-repeat="OLDCO"'));
      expect(html.split('QUOTE-TEXT').length - 1).toBe(2); // NEWCO's two signals only; the repeat shows no quote
    }
  });
  it('short email body', async () => {
    const html = await renderShortEmailHtml(d, { audience: 'analyst', bar: 5 });
    expect(html).toContain('data-short-card="NEWCO"');
    expect(html).not.toContain('data-short-card="OLDCO"');
    expect(html).toMatch(repeatLine);
    expect(html).toContain('New today');
    expect(html).toMatch(/2 card\(s\), 1 new/);
  });
  it('a digest without D119 marks renders as before (every card full, no tag)', async () => {
    const html = await renderEmailHtml(digest(), {});
    expect(html).toContain('data-card="OLDCO"');
    expect(html).not.toContain('New today');
    expect(html).not.toContain('data-repeat');
  });
});
