import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseXbrlList } from '../src/sources/bse.ts';

// Corp_FinanceResult_ng_new for HUL (500696), recorded 2026-10-23 (first 24 rows).
const json = JSON.parse(readFileSync(new URL('./fixtures/bse/xbrl-list-500696-20261023.json', import.meta.url), 'utf8')) as unknown;

describe('BSE results XBRL list (B-09 backfill)', () => {
  const qs = parseXbrlList(json);

  it('one row per quarter (Q codes only), newest first', () => {
    expect(qs.slice(0, 5).map((q) => q.periodEnd)).toEqual(['2026-06-30', '2026-03-31', '2025-12-31', '2025-09-30', '2025-06-30']);
    expect(new Set(qs.map((q) => q.periodEnd)).size).toBe(qs.length);
  });

  it('consolidated file, Integrated Filing names mapped to the IFIndAs .xml that B-07 parses', () => {
    // same URL as the committed fixture hindunilvr-q4fy26-consolidated.xml
    expect(qs[1]!.url).toBe('https://www.bseindia.com/XBRLFILES/IFIndasDuplicateUploadDocument/Integrated_Finance_Ind_As_500696_30042026090629_IFIndAs.xml');
    expect(qs[0]!.filedAt.toISOString()).toBe('2026-07-28T14:10:21.000Z');
    // Q1 FY27 has no .xml on BSE (404); the inline-XBRL .html is the fallback
    expect(qs[0]!.ixbrlUrl).toBe('https://www.bseindia.com/XBRLFILES/IFIndasDuplicateUploadDocument/Integrated_Finance_Ind_As_500696_28072026074202_IFIndAs.html');
  });
});
