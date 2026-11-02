import { describe, expect, it } from 'vitest';
import { digestRow } from '../src/digest/record.ts';
import { DISCLAIMER, type DigestFooter, type DigestJSON } from '../src/digest/digest-json.ts';

// D109 (S37: the digest rows of 28/29 Oct had n_cards 0 and footer null): the row for a date keeps what was built and sent.
const footer: DigestFooter = {
  discovered: 9, analysed: 4, failed: [{ label: 'A', url: 'u', error: 'e' }], needsOcr: [{ label: 'B', url: 'u' }, { label: 'C', url: 'u' }],
  sourcesUnreachable: ['xbrl: 403'], spendInr: 55.58, capInr: 200, staleDays: 100, staleStocks: [{ symbol: 'X', lastPeriodEnd: null }], backlog: 17,
  skippedPrompts: [], linkOnly: [{ label: 'I', url: 'u', reason: 'r' }], bse: { date: '2026-10-29', api: 9, apiCap: 12, www: 2, wwwCap: 40, paused: true },
};
const card = (symbol: string) => ({ stock: { symbol, name: symbol }, score: 5, signals: [], why: null, scenarios: null, whatToCheck: [] });
const digest = (cards: number, overflow: number, checklist: number): DigestJSON => ({
  version: 1, forDate: '2026-10-29', footer, disclaimer: DISCLAIMER,
  cards: Array.from({ length: cards }, (_, i) => card(`C${i}`)),
  overflow: Array.from({ length: overflow }, (_, i) => ({ stock: { symbol: `O${i}`, name: 'o' }, score: 1, top: 't' })),
  checklistUpdates: Array.from({ length: checklist }, (_, i) => ({ symbol: `K${i}`, sections: [{} as never] })),
});

describe('D109 digest row: n_cards, checklist updates, overflow and footer counts', () => {
  it('sums cards over tenants; keeps each tenant\'s counts and the footer counts (no addresses, no lists)', () => {
    const row = digestRow([{ tenantId: 'analyst-bfsi-01', digest: digest(10, 33, 17) }, { tenantId: 'milind', digest: digest(0, 0, 0) }], footer);
    expect(row).toEqual({
      nCards: 10,
      footer: {
        tenants: {
          'analyst-bfsi-01': { cards: 10, staleStocks: 1, discovered: 9, checklistUpdates: 17, overflow: 33, list: Array.from({ length: 10 }, (_, i) => ({ symbol: `C${i}`, score: 5, firstShown: null, types: [] })) }, // D119
          milind: { cards: 0, staleStocks: 1, discovered: 9, checklistUpdates: 0, overflow: 0, list: [] }, // D122 (6): each tenant's own counts
        },
        discovered: 9, analysed: 4, failed: 1, needsOcr: 2, linkOnly: 1, sourcesUnreachable: 1, staleStocks: 1, backlog: 17, spendInr: 55.58, capInr: 200,
        bse: { api: 9, apiCap: 12, www: 2, wwwCap: 40, paused: true },
      },
    });
  });

  it('the single digest without tenants is keyed "-"', () => {
    expect(digestRow([{ tenantId: null, digest: digest(3, 1, 0) }], { ...footer, bse: undefined, linkOnly: undefined }).footer).toMatchObject({ tenants: { '-': { cards: 3, overflow: 1 } }, linkOnly: 0, bse: null });
  });
});
