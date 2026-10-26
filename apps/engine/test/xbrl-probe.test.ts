import { describe, expect, it } from 'vitest';
import type { XbrlQuarter } from '../src/sources/bse.ts';
import type { ListCache } from '../src/stages/history-backfill.ts';
import { probeXbrl } from '../src/stages/xbrl-probe.ts';

const q = (code: string, end: string, ext = 'html'): XbrlQuarter => ({
  quarterCode: end, periodEnd: end, filedAt: new Date(`${end}T00:00:00Z`), url: `https://www.bseindia.com/XBRLFILES/IF_${code}_${end}.${ext}`, ixbrlUrl: null, standalone: null,
});
const cache = (seed: Record<string, XbrlQuarter[]> = {}): ListCache & { map: Map<string, XbrlQuarter[]> } => {
  const map = new Map(Object.entries(seed));
  return { map, get: (c) => map.get(c) ?? null, put: (c, x) => void map.set(c, x) };
};

describe('ce xbrl probe (non-life insurer fixtures)', () => {
  it('lists each stock once, fetches only its latest quarter raw, saves it and shares the list with the backfill cache', async () => {
    const sent: string[] = [];
    const saved: Record<string, string> = {};
    const lists = cache();
    const r = await probeXbrl({
      stocks: [
        { name: 'ICICIGI', bseCode: '540716' },
        { name: 'GICRE', bseCode: '540755' },
      ],
      list: async (code) => (sent.push(`list ${code}`), [q(code, '2026-06-30'), q(code, '2026-09-30'), q(code, '2026-03-31', 'xml')]),
      get: async (url) => (sent.push(url), `<html>${url}</html>`),
      lists,
      save: (file, text) => void (saved[file] = text),
    });
    expect(sent).toEqual([
      'list 540716',
      'https://www.bseindia.com/XBRLFILES/IF_540716_2026-09-30.html',
      'list 540755',
      'https://www.bseindia.com/XBRLFILES/IF_540755_2026-09-30.html',
    ]);
    expect(Object.keys(saved)).toEqual(['icicigi-2026-09-30-bse-IF_540716_2026-09-30.html', 'gicre-2026-09-30-bse-IF_540755_2026-09-30.html']);
    expect(r.map((x) => [x.name, x.status])).toEqual([
      ['ICICIGI', 'saved'],
      ['GICRE', 'saved'],
    ]);
    expect(lists.map.get('540716')).toHaveLength(3);
  });

  it('uses a list cached today (0 list requests) and reports a stock with no listed quarter; an error stops the rest', async () => {
    const sent: string[] = [];
    const r = await probeXbrl({
      stocks: [
        { name: 'A', bseCode: '500001' },
        { name: 'B', bseCode: '500002' },
        { name: 'C', bseCode: '500003' },
      ],
      list: async (code) => {
        sent.push(`list ${code}`);
        if (code === '500002') return [];
        throw new Error('403 blocked');
      },
      get: async (url) => (sent.push(url), 'x'),
      lists: cache({ '500001': [q('500001', '2026-09-30')] }),
      save: () => {},
    });
    expect(sent).toEqual(['https://www.bseindia.com/XBRLFILES/IF_500001_2026-09-30.html', 'list 500002', 'list 500003']);
    expect(r.map((x) => [x.name, x.status, x.note])).toEqual([
      ['A', 'saved', expect.stringContaining('list cached')],
      ['B', 'not_listed', null],
      ['C', 'failed', '403 blocked'],
    ]);
  });
});
