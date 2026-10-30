import { describe, expect, it } from 'vitest';
import { renderShadowReport, type ShadowDay } from '../src/stages/shadow-report.ts';

describe('ce shadow-report --days N (D92): the BSE block risk measured during the shadow run', () => {
  it('one row per IST day: requests per host and slot, blocks, XBRL ingested, filings found only on BSE; then totals', () => {
    const days: ShadowDay[] = [
      { date: '2026-10-28', api: 11, www: 9, bySlot: { 'sweep 05:30': 19, 'bhavcopy 07:30': 1 }, blockedAt: null, blockedBy: null, pauseReason: null, xbrlIngested: 4, bseOnly: [] },
      { date: '2026-10-29', api: 3, www: 0, bySlot: { 'sweep 05:30': 3 }, blockedAt: new Date('2026-10-29T00:02:10Z'), blockedBy: 'sweep 05:30', pauseReason: '403', xbrlIngested: 0, bseOnly: ['NSDL RESULTS filed 2026-10-28 (#2601)'] },
    ];
    expect(renderShadowReport(days, { api: 12, www: 40 }, 2)).toEqual([
      'shadow report: last 2 IST day(s); caps api 12 / www 40 per day',
      '| IST day | api | www | by slot | blocked | XBRL ingested | only on BSE |',
      '|---|---|---|---|---|---|---|',
      '| 2026-10-28 | 11 | 9 | sweep 05:30: 19, bhavcopy 07:30: 1 | no | 4 | 0 |',
      '| 2026-10-29 | 3 | 0 | sweep 05:30: 3 | yes, 05:32 IST (sweep 05:30) | 0 | 1 |',
      'total: api 14, www 9, blocked days 1 of 2, XBRL ingested 4, filings only on BSE 1',
      '  only on BSE 2026-10-29: NSDL RESULTS filed 2026-10-28 (#2601)',
    ]);
  });

  it('a day with no BSE request is still listed (0s), so a quiet day is visible', () => {
    const quiet: ShadowDay = { date: '2026-10-30', api: 0, www: 0, bySlot: {}, blockedAt: null, blockedBy: null, pauseReason: null, xbrlIngested: 0, bseOnly: [] };
    expect(renderShadowReport([quiet], { api: 12, www: 40 }, 1)[3]).toBe('| 2026-10-30 | 0 | 0 | - | no | 0 | 0 |');
  });
});
