import { describe, expect, it } from 'vitest';
import { g0LogRow, runG0 } from '../src/gates/g0.ts';
import type { FilingRef, FilingSource, Stock } from '../src/sources/types.ts';

const stock = (id: number): Stock => ({ id, nseSymbol: `S${id}`, bseCode: `50000${id}`, isin: `INE00000000${id}`, name: `S${id}`, active: true });
const ref = (stockId: number, docType: FilingRef['docType']): FilingRef => ({
  source: 'bse', sourceId: `${stockId}-${docType}`, stockId, docType, title: 't', url: 'u', filedAt: new Date('2026-08-01T00:00:00Z'),
});

describe('G0 source gate (B-04)', () => {
  it('counts stocks with ≥ 1 RESULTS filing in the last 120 days; errors count as misses', async () => {
    const now = new Date('2026-10-21T12:00:00+05:30');
    const seen: Date[] = [];
    const source: FilingSource = {
      name: 'bse',
      async listFilings(s, since) {
        seen.push(since);
        if (s.id === 3) throw new Error('HTTP 503');
        return s.id === 1 ? [ref(1, 'OTHER'), ref(1, 'RESULTS')] : [ref(s.id, 'TRANSCRIPT')];
      },
      async download() {
        throw new Error('not used');
      },
    };
    const r = await runG0(source, [stock(1), stock(2), stock(3)], now);
    expect(seen[0]!.toISOString()).toBe(new Date(now.getTime() - 120 * 86_400_000).toISOString());
    expect([r.hits, r.total]).toEqual([1, 3]);
    expect(r.misses).toEqual(['S2 (500002): 0 RESULTS of 1 filings', 'S3 (500003): error HTTP 503']);
    expect(g0LogRow(1, r)).toBe('| 1 | 2026-10-21 12:00 IST | 1/3 | 33.3 % | S2 (500002): 0 RESULTS of 1 filings; S3 (500003): error HTTP 503 |');
  });
});
