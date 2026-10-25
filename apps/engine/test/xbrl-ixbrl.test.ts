import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ixbrlToInstance } from '../src/xbrl/ixbrl.ts';
import { parseResultsXbrl } from '../src/xbrl/parse.ts';

// HUL Q1 FY27 consolidated: BSE publishes only the inline-XBRL .html for this quarter (taxonomy 2026-01-31); the .xml 404s.
const html = readFileSync(new URL('./fixtures/xbrl/hindunilvr-q1fy27-consolidated.ixbrl.html', import.meta.url), 'utf8');

describe('inline XBRL → instance (B-09 backfill, D5)', () => {
  it('HUL Q1 FY27 parses like an Integrated Filing instance; values scaled to INR', () => {
    const r = parseResultsXbrl(ixbrlToInstance(html));
    expect(r.kind).toBe('results');
    if (r.kind !== 'results') return;
    expect([r.format, r.basis, r.scripCode, r.periodStart, r.periodEnd]).toEqual(['integrated_filing', 'consolidated', '500696', '2026-04-01', '2026-06-30']);
    expect(r.metrics.revenue_from_operations?.value).toBe(17_341e7); // ₹17,341 cr
    expect(r.metrics.total_expenses?.value).toBe(13_822e7);
    expect(r.metrics.finance_costs?.value).toBe(75e7);
    expect(r.metrics.depreciation_amortisation?.value).toBe(353e7);
    expect(r.metrics.pat_owners?.value).toBe(2_673e7);
    expect(r.metrics.eps_diluted?.value).toBe(11.38);
    expect(r.metrics.paid_up_equity_capital?.value).toBe(235e7);
    expect(r.metrics.face_value?.value).toBe(1);
  });

  it('HUL Q1 FY26 (no DateOfStart/EndOfReportingPeriod facts): period from the report context OneD', () => {
    const q1fy26 = readFileSync(new URL('./fixtures/xbrl/hindunilvr-q1fy26-consolidated.ixbrl.html', import.meta.url), 'utf8');
    const r = parseResultsXbrl(ixbrlToInstance(q1fy26));
    expect(r.kind).toBe('results');
    if (r.kind !== 'results') return;
    expect([r.basis, r.periodStart, r.periodEnd]).toEqual(['consolidated', '2025-04-01', '2025-06-30']);
    expect(r.metrics.pat_owners?.value).toBeGreaterThan(0);
  });

  it('sign="-", Indian digit grouping and scale', () => {
    const doc = `<html><body><ix:header><ix:resources><xbrli:context id='C'><xbrli:entity><xbrli:identifier scheme='s'>1</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2026-04-01</xbrli:startDate><xbrli:endDate>2026-06-30</xbrli:endDate></xbrli:period></xbrli:context></ix:resources></ix:header>
      <ix:nonFraction name='in-capmkt:FinanceCosts' contextRef='C' unitRef='INR' scale='5' sign='-' format='ixt3:numdotdecimalin'>1,23,456.50</ix:nonFraction></body></html>`;
    expect(ixbrlToInstance(doc)).toContain(`<in-capmkt:FinanceCosts contextRef="C" unitRef="INR">-12345650000</in-capmkt:FinanceCosts>`);
  });
});
