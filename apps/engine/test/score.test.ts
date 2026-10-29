import { describe, expect, it } from 'vitest';
import { getsCard, rankForCards, recencyWeight, stockScore } from '../src/signals/score.ts';

const NOW = new Date('2026-10-26T01:30:00Z'); // 07:00 IST
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
let n = 0; // each helper signal its own type, so the pre-D102 sums below stay within the top-3 rule
const s = (symbol: string, severity: number, days = 0) => ({ stock: { symbol }, ruleId: `t${n++}`, severity, detectedAt: ago(days) });

describe('B-15 stock score (spec §5: severity × recency weight, 1.0 today → 0.5 at 7 days)', () => {
  it('weight 1.0 at day 0', () => {
    expect(recencyWeight(0)).toBe(1);
    expect(stockScore([s('A', 4)], NOW)).toBe(4);
  });

  it('weight 0.75 at day 3.5 (linear)', () => {
    expect(recencyWeight(3.5)).toBe(0.75);
    expect(stockScore([s('A', 4, 3.5)], NOW)).toBe(3);
  });

  it('weight 0.5 at day 7', () => {
    expect(recencyWeight(7)).toBe(0.5);
    expect(stockScore([s('A', 4, 7)], NOW)).toBe(2);
  });

  it('beyond 7 days (and from the future) a signal counts 0, also a severity-5 one', () => {
    expect([7.001, 8, 30, -0.01].map(recencyWeight)).toEqual([0, 0, 0, 0]);
    expect(stockScore([s('A', 5, 8), s('A', 3, 1)], NOW)).toBeCloseTo(3 * (1 - 1 / 14), 10);
    expect(getsCard([s('A', 5, 8)], NOW, 4)).toBe(false);
  });

  it('threshold edge: score exactly 4 gets a card, just under does not', () => {
    expect(getsCard([s('A', 4)], NOW, 4)).toBe(true); // 4.0
    expect(getsCard([s('A', 2), s('A', 2)], NOW, 4)).toBe(true); // 4.0 from two signals
    expect(getsCard([s('A', 4, 0.1)], NOW, 4)).toBe(false); // 3.97 (the card score, 2 decimals)
    expect(getsCard([s('A', 4, 0.01)], NOW, 4)).toBe(true); // 3.997 shows as 4 on the card, so it counts as 4
    expect(getsCard([s('A', 3), s('A', 2, 7)], NOW, 4)).toBe(true); // 3 + 1
  });

  it('severity-5 override: a card below the threshold', () => {
    expect(stockScore([s('A', 5, 7)], NOW)).toBe(2.5);
    expect(getsCard([s('A', 5, 7)], NOW, 4)).toBe(true);
    expect(getsCard([s('A', 4, 7)], NOW, 4)).toBe(false);
  });

  it('ranking: score desc; ties by symbol; non-qualifying stocks left out; a card lists its signals by severity × weight', () => {
    const ranked = rankForCards([s('ZED', 4), s('ABC', 2), s('ABC', 2), s('TOP', 5), s('TOP', 1, 2), s('LOW', 3), s('MID', 5, 7)], NOW, 4);
    expect(ranked.map((r) => [r.sigs[0]!.stock.symbol, r.score])).toEqual([['TOP', 5.86], ['ABC', 4], ['ZED', 4], ['MID', 2.5]]);
    expect(ranked[0]!.sigs.map((x) => x.severity)).toEqual([5, 1]);
  });
});

describe('D102 stock score = top 3 signals by severity × recency weight, at most one per signal type', () => {
  const t = (symbol: string, type: string, severity: number, days = 0) => ({ stock: { symbol }, ruleId: type, severity, detectedAt: ago(days) });

  it('a stock with 20 low-severity signals no longer outranks a stock with 2 high-severity ones', () => {
    const many = Array.from({ length: 20 }, (_, i) => t('MANY', `type${i}`, 2));
    const ranked = rankForCards([...many, t('TWO', 'guidance_down', 5), t('TWO', 'auditor_flag', 4)], NOW, 4);
    expect(ranked.map((r) => [r.sigs[0]!.stock.symbol, r.score])).toEqual([['TWO', 9], ['MANY', 6]]);
  });

  it('only the strongest signal of each type counts, and at most 3 types', () => {
    expect(stockScore([t('A', 'tone_shift', 4), t('A', 'tone_shift', 4), t('A', 'tone_shift', 3)], NOW)).toBe(4);
    expect(stockScore([t('A', 'a', 4), t('A', 'b', 3), t('A', 'c', 2), t('A', 'd', 1)], NOW)).toBe(9);
    // severity × weight decides, not severity alone: a fresh 4 (4.0) beats a 7-day-old 5 (2.5) of the same type
    expect(stockScore([t('A', 'x', 5, 7), t('A', 'x', 4)], NOW)).toBe(4);
  });

  it('the severity-5 override stays (inside the window)', () => {
    expect(getsCard([t('A', 'guidance_down', 5, 7)], NOW, 10)).toBe(true);
    expect(getsCard([t('A', 'guidance_down', 4), t('A', 'tone_shift', 4)], NOW, 10)).toBe(false);
  });

  it('card order: one signal per type first (strongest first), then the rest by severity × weight', () => {
    const [r] = rankForCards([t('A', 'tone_shift', 3), t('A', 'tone_shift', 3, 1), t('A', 'guidance_up', 4, 2), t('A', 'new_segment', 2)], NOW, 0);
    expect(r!.sigs.map((x) => [x.ruleId, x.severity])).toEqual([['guidance_up', 4], ['tone_shift', 3], ['new_segment', 2], ['tone_shift', 3]]);
  });
});

describe('D102 tie-break: equal score → total evidence (Σ over all live signals), then newest signal, then symbol', () => {
  const t = (symbol: string, type: string, severity: number, days = 0) => ({ stock: { symbol }, ruleId: type, severity, detectedAt: ago(days) });

  it('more total evidence wins a tie on the top-3 score', () => {
    const ranked = rankForCards([t('AAA', 'a', 4), t('ZZZ', 'a', 4), t('ZZZ', 'a', 3)], NOW, 0);
    expect(ranked.map((r) => [r.sigs[0]!.stock.symbol, r.score])).toEqual([['ZZZ', 4], ['AAA', 4]]);
  });

  it('equal score and total evidence: the stock with the newest signal wins', () => {
    const ranked = rankForCards([t('AAA', 'a', 4, 7), t('AAA', 'b', 3, 7), t('ZZZ', 'a', 3), t('ZZZ', 'b', 1, 7)], NOW, 0); // both 3.5 and Σ 3.5
    expect(ranked.map((r) => [r.sigs[0]!.stock.symbol, r.score])).toEqual([['ZZZ', 3.5], ['AAA', 3.5]]);
  });

  it('all equal: symbol decides', () => {
    const ranked = rankForCards([t('ZZZ', 'a', 4), t('AAA', 'a', 4)], NOW, 0);
    expect(ranked.map((r) => r.sigs[0]!.stock.symbol)).toEqual(['AAA', 'ZZZ']);
  });
});

describe('D104 recency by filing date: age = now − the document\'s filed_at, else detected_at', () => {
  const f = (symbol: string, type: string, severity: number, detectedDays: number, filedDays: number | null) =>
    ({ stock: { symbol }, ruleId: type, severity, detectedAt: ago(detectedDays), filedAt: filedDays === null ? null : ago(filedDays) });

  it('a July deck detected yesterday scores 0, is never a card, and is not ranked at all', () => {
    const july = f('OLD', 'mgmt_change', 5, 1, 95);
    expect(stockScore([july], NOW)).toBe(0);
    expect(getsCard([july], NOW, 4)).toBe(false); // the severity-5 override needs a filing inside the window too
    expect(rankForCards([july], NOW, 0)).toEqual([]);
  });

  it('a filing from 2 days ago scores as now (weight by its filed date, detected today)', () => {
    expect(stockScore([f('NEW', 'tone_shift', 4, 0, 2)], NOW)).toBe(4 * (1 - 2 / 14));
  });

  it('no filed_at: falls back to detected_at', () => {
    expect(stockScore([f('X', 'tone_shift', 4, 0, null)], NOW)).toBe(4);
  });

  it('top-3, tie-break evidence and card order ignore old filings of a mixed stock', () => {
    const [r] = rankForCards([f('MIX', 'a', 5, 1, 90), f('MIX', 'b', 3, 1, 1), f('MIX', 'c', 2, 1, 30)], NOW, 0);
    expect(r!.sigs.map((x) => x.ruleId)).toEqual(['b']);
    expect(r!.score).toBe(Math.round(3 * (1 - 1 / 14) * 100) / 100);
  });
});
