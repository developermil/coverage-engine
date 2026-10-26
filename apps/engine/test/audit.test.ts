import { describe, expect, it } from 'vitest';
import { RequestCapError, SourceBlockedError } from '../src/sources/http.ts';
import type { FilingRef } from '../src/sources/types.ts';
import { runAudit, sampleStocks } from '../src/stages/audit.ts';

const t = (iso: string) => new Date(iso);
const ref = (stockId: number, sourceId: string, docType: FilingRef['docType'], at: string): FilingRef => ({ source: 'bse', sourceId, stockId, docType, title: `${docType} ${sourceId}`, url: `https://x/${sourceId}.pdf`, filedAt: t(at) });
const STOCKS = [1, 2, 3, 4].map((id) => ({ id, nseSymbol: `S${id}`, bseCode: `50000${id}`, isin: `INE00000000${id}`, name: `Stock ${id}`, active: true }));

describe('B-21 miss audit', () => {
  it('samples n stocks reproducibly by seed, without repeats', () => {
    const a = sampleStocks(STOCKS, 3, 7).map((s) => s.id);
    expect(sampleStocks(STOCKS, 3, 7).map((s) => s.id)).toEqual(a);
    expect(new Set(a).size).toBe(3);
    expect(sampleStocks(STOCKS, 10, 1)).toHaveLength(4);
  });

  it('per-stock BSE listing vs stored docs: RESULTS / TRANSCRIPT / AR only, NSE copies within 15 min count, a capped stock is not audited', async () => {
    const listed: Record<number, FilingRef[]> = {
      1: [ref(1, 'b1', 'RESULTS', '2026-10-24T10:00:00Z'), ref(1, 'b2', 'RESULTS', '2026-10-24T12:00:00Z'), ref(1, 'b3', 'OTHER', '2026-10-24T13:00:00Z')],
      2: [ref(2, 'b4', 'TRANSCRIPT', '2026-10-25T09:00:00Z'), ref(2, 'b5', 'ANNUAL_REPORT', '2026-10-25T09:30:00Z')],
    };
    const stored: Record<number, { source: string; sourceId: string; filedAt: Date }[]> = {
      1: [{ source: 'bse', sourceId: 'b1', filedAt: t('2026-10-24T10:00:00Z') }, { source: 'nse', sourceId: 'n1', filedAt: t('2026-10-24T12:10:00Z') }],
      2: [{ source: 'bse', sourceId: 'b5', filedAt: t('2026-10-25T09:30:00Z') }, { source: 'nse', sourceId: 'n2', filedAt: t('2026-10-25T10:00:00Z') }],
    };
    const r = await runAudit({
      stocks: STOCKS.slice(0, 3), since: t('2026-10-21T00:00:00Z'), until: t('2026-10-26T00:00:00Z'),
      list: async (s) => {
        if (s.id === 3) throw new RequestCapError('api.bseindia.com', 2);
        return listed[s.id]!;
      },
      stored: async (stockId) => stored[stockId] ?? [],
    });
    expect(r.rows.map((x) => [x.symbol, x.listed, x.viaBse, x.viaNse, x.missed.map((m) => m.sourceId), x.note ?? null])).toEqual([
      ['S1', 2, 1, 1, [], null],
      ['S2', 2, 1, 0, ['b4'], null], // NSE copy filed 60 min later is not the same filing
      ['S3', 0, 0, 0, [], 'not audited (api.bseindia.com: run cap of 2 requests reached; not sent)'],
    ]);
    expect([r.audited, r.missedTotal, r.notAudited]).toEqual([2, 1, 1]);
  });

  it('a block stops the audit (rethrown, nothing more asked)', async () => {
    let asked = 0;
    const run = runAudit({
      stocks: STOCKS, since: t('2026-10-21T00:00:00Z'), until: t('2026-10-26T00:00:00Z'),
      list: async () => {
        asked++;
        throw new SourceBlockedError(403, 'https://api.bseindia.com/x', 'blocked');
      },
      stored: async () => [],
    });
    await expect(run).rejects.toBeInstanceOf(SourceBlockedError);
    expect(asked).toBe(1);
  });
});
