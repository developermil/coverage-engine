import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import { ingestXbrl } from '../src/metrics/ingest.ts';
import { chooseFiling, parseResultsXbrl, type XbrlResults } from '../src/xbrl/parse.ts';

// B-07: Ind-AS results XBRL (Reg 33 Main_Ind_As and Integrated Filing IFIndAs) → metric rows.
const DIR = new URL('./fixtures/xbrl/', import.meta.url);
const xml = (name: string) => readFileSync(new URL(name, DIR), 'utf8');
const STOCKS = ['dabur', 'hindunilvr', 'maruti', 'cipla', 'bel'];
const UNIT_TO_INR: Record<string, number> = { 'INR crore': 1e7, 'INR million': 1e6, 'INR lakh': 1e5, INR: 1 };

const expected = readFileSync(new URL('expected-80.csv', DIR), 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((l) => {
    const [stock, quarter, , metric, value, unit] = l.split(',');
    return { stock: stock!, quarter: quarter!, metric: metric!, inr: Number(value) * UNIT_TO_INR[unit!]! };
  });

/** Within 0.5 % (exact for zero). */
const within = (got: number, want: number) => (want === 0 ? got === 0 : Math.abs(got - want) / Math.abs(want) <= 0.005);

const asResults = (r: ReturnType<typeof parseResultsXbrl>): XbrlResults => {
  if (r.kind !== 'results') throw new Error(`skipped: ${r.reason}`);
  return r;
};

describe('XBRL parser (B-07)', () => {
  it('reads both formats: quarter context, consolidated basis, rounding level, values in INR', () => {
    const reg33 = asResults(parseResultsXbrl(xml('dabur-q2fy25-consolidated.xml')));
    expect(reg33).toMatchObject({ format: 'reg33', basis: 'consolidated', scripCode: '500096', periodStart: '2024-07-01', periodEnd: '2024-09-30', rounding: 'Crores' });
    expect(reg33.metrics.revenue_from_operations).toEqual({ value: 30285900000, unit: 'INR', method: 'xbrl' });
    const integ = asResults(parseResultsXbrl(xml('bel-q4fy26-consolidated.xml')));
    expect(integ).toMatchObject({ format: 'integrated_filing', basis: 'consolidated', periodStart: '2026-01-01', periodEnd: '2026-03-31', rounding: 'Lakhs' });
    expect(integ.metrics.eps_diluted).toEqual({ value: 3.04, unit: 'INR/share', method: 'xbrl' });
    expect(integ.metrics.ebitda?.method).toBe('computed');
  });

  it('Q4 FY26: 40/40 within 0.5 % of the values read from the results PDFs (expected-80.csv)', () => {
    const misses: string[] = [];
    let n = 0;
    for (const s of STOCKS) {
      const r = asResults(parseResultsXbrl(xml(`${s}-q4fy26-consolidated.xml`)));
      for (const e of expected.filter((x) => x.stock === s.toUpperCase() && x.quarter === 'Q4FY26')) {
        n++;
        const got = r.metrics[e.metric as keyof typeof r.metrics]?.value;
        if (got === undefined || !within(got, e.inr)) misses.push(`${e.stock} ${e.metric}: got ${got}, want ${e.inr}`);
      }
    }
    expect(n).toBe(40);
    expect(misses).toEqual([]);
  });

  it('uses the quarter context, not the year-to-date one (FourD)', () => {
    const r = asResults(parseResultsXbrl(xml('dabur-q4fy26-consolidated.xml')));
    expect(r.metrics.revenue_from_operations?.value).toBe(30380200000); // FY26 total would be ~4x
  });

  it('EPS is diluted from continuing and discontinued operations', () => {
    // HUL Q4 FY26: 12.72 total vs 12.76 continuing only
    expect(asResults(parseResultsXbrl(xml('hindunilvr-q4fy26-consolidated.xml'))).metrics.eps_diluted?.value).toBe(12.72);
  });

  // D45: debt/equity for debt_change.
  it('equity attributable to owners is read at the balance-sheet date on every Sep/Mar fixture', () => {
    for (const s of STOCKS) for (const q of ['q2fy25', 'q4fy26']) {
      const r = asResults(parseResultsXbrl(xml(`${s}-${q}-consolidated.xml`)));
      expect(r.metrics.equity_owners?.value, `${s} ${q}`).toBeGreaterThan(0);
    }
  });

  it('balance-sheet facts missing (Jun/Dec quarter) → total_borrowings absent, not 0', () => {
    const noBs = xml('cipla-q4fy26-consolidated.xml').replace(/<[\w-]+:Borrowings(Noncurrent|Current) [^>]*>[^<]*<\/[\w-]+:Borrowings\1>/g, '');
    const r = asResults(parseResultsXbrl(noBs));
    expect(r.metrics.total_borrowings).toBeUndefined();
    expect(r.metrics.revenue_from_operations).toBeDefined();
  });

  it('a missing EBITDA input → ebitda absent', () => {
    const r = asResults(parseResultsXbrl(xml('cipla-q4fy26-consolidated.xml').replace(/<[\w-]+:FinanceCosts [^>]*>[^<]*<\/[\w-]+:FinanceCosts>/g, '')));
    expect(r.metrics.finance_costs).toBeUndefined();
    expect(r.metrics.ebitda).toBeUndefined();
  });

  it('consolidated is chosen when both standalone and consolidated exist', () => {
    const consolidated = xml('maruti-q4fy26-consolidated.xml');
    const standalone = consolidated.replace(/(NatureOfReportStandaloneConsolidated [^>]*>)Consolidated</, '$1Standalone<');
    const s = asResults(parseResultsXbrl(standalone));
    const c = asResults(parseResultsXbrl(consolidated));
    expect(s.basis).toBe('standalone');
    expect(chooseFiling([s, c])).toBe(c);
    expect(chooseFiling([c, s])).toBe(c);
    expect(chooseFiling([s])).toBe(s);
  });

  it('banks / NBFCs / insurers are detected and routed to the BFSI parser (B-07c, D49; was: skipped)', () => {
    const base = xml('dabur-q4fy26-consolidated.xml');
    const bankHeader = base.replace('<!--IFIndAs V2.0 (06-02-2026)-->', '<!--IFBanking V2.0-->');
    // D51: InterestExpended, not InterestEarned (NBFCs file InterestEarned too).
    const bankFact = base.replace('<in-capmkt:FinanceCosts ', '<in-capmkt:InterestExpended contextRef="OneD" unitRef="INR" decimals="-5">1</in-capmkt:InterestExpended><in-capmkt:FinanceCosts ');
    const insurer = base.replace('in-capmkt-ent-2026-01-31.xsd', 'in-capmkt-ent-Insurance-2026-01-31.xsd');
    const nbfc = xml('dabur-q2fy25-consolidated.xml').replace('<!--FRIndAs-->', '<!--FRNBFCIndAs-->');
    for (const [name, x, sector] of [['header', bankHeader, 'bank'], ['fact', bankFact, 'bank'], ['schema', insurer, 'insurer'], ['nbfc', nbfc, 'nbfc']] as const) {
      const r = asResults(parseResultsXbrl(x));
      expect([r.format, r.sector, r.metrics.ebitda], name).toEqual(['bfsi', sector, undefined]);
    }
    expect(asResults(parseResultsXbrl(base)).sector).toBeNull();
  });

  it('InterestIncome / NetInterestIncome on a non-financial header: parsed, with a warning (B-07 Q1)', async () => {
    const base = xml('dabur-q4fy26-consolidated.xml');
    for (const c of ['InterestIncome', 'NetInterestIncome']) {
      const x = base.replace('<in-capmkt:FinanceCosts ', `<in-capmkt:${c} contextRef="OneD" unitRef="INR" decimals="-5">1</in-capmkt:${c}><in-capmkt:FinanceCosts `);
      const r = asResults(parseResultsXbrl(x));
      expect(r.warnings, c).toEqual([expect.stringContaining(`concept ${c} on a non-financial format`)]);
      const logs: string[] = [];
      const w = await ingestXbrl({ repo: new MemoryMetricRepo(), stockId: 1, sourceDocId: 2, xmls: [x], log: (m) => logs.push(m) });
      expect(w.kind, c).toBe('written');
      expect(logs, c).toEqual([expect.stringMatching(new RegExp(`stock 1 doc 2: warning, concept ${c}`))]);
    }
    expect(asResults(parseResultsXbrl(base)).warnings).toEqual([]);
  });
});

describe('XBRL valuation inputs (B-08)', () => {
  it('Q4 (fiscal year end): FY diluted EPS from the 4-quarter context, paid-up capital, face value', () => {
    const r = asResults(parseResultsXbrl(xml('maruti-q4fy26-consolidated.xml')));
    expect(r.metrics.eps_diluted_fy).toEqual({ value: 466.9, unit: 'INR/share', method: 'xbrl' });
    expect(r.metrics.paid_up_equity_capital).toEqual({ value: 1572000000, unit: 'INR', method: 'xbrl' });
    expect(r.metrics.face_value).toEqual({ value: 5, unit: 'INR/share', method: 'xbrl' });
  });

  it('Q2 (half-year to date): no FY EPS', () => {
    const r = asResults(parseResultsXbrl(xml('dabur-q2fy25-consolidated.xml')));
    expect(r.metrics.eps_diluted).toBeDefined();
    expect(r.metrics.eps_diluted_fy).toBeUndefined();
    expect(r.metrics.face_value?.value).toBe(1);
  });
});

describe('XBRL → metric table (B-07)', () => {
  it('writes 12 rows (8 B-07 + 3 B-08 valuation inputs + equity_owners D45; method xbrl, ebitda computed, source_doc_id) and upserts on (stock, period_end, metric)', async () => {
    const repo = new MemoryMetricRepo();
    const a = await ingestXbrl({ repo, stockId: 7, sourceDocId: 42, xmls: [xml('cipla-q4fy26-consolidated.xml')] });
    expect(a).toEqual({ kind: 'written', basis: 'consolidated', periodEnd: '2026-03-31', rows: 12 });
    expect(repo.rows).toHaveLength(12);
    const ebitda = repo.rows.find((r) => r.metricName === 'ebitda')!;
    expect(ebitda).toMatchObject({ stockId: 7, sourceDocId: 42, method: 'computed', unit: 'INR' });
    expect(ebitda.periodEnd.toISOString()).toBe('2026-03-31T00:00:00.000Z');
    expect(repo.rows.filter((r) => r.method === 'xbrl')).toHaveLength(11);

    await ingestXbrl({ repo, stockId: 7, sourceDocId: 43, xmls: [xml('cipla-q4fy26-consolidated.xml')] });
    expect(repo.rows).toHaveLength(12);
    expect(repo.rows.every((r) => r.sourceDocId === 43)).toBe(true);
  });

  it('an unsupported financial filing (no profit concept) writes nothing and logs the reason', async () => {
    const repo = new MemoryMetricRepo();
    const logs: string[] = [];
    const bank = xml('dabur-q4fy26-consolidated.xml')
      .replace('<!--IFIndAs V2.0 (06-02-2026)-->', '<!--IFBanking V2.0-->')
      .replace(/ProfitOrLossAttributableToOwnersOfParent|ProfitLossForPeriod/g, 'SomethingElse');
    const r = await ingestXbrl({ repo, stockId: 1, sourceDocId: 1, xmls: [bank], log: (m) => logs.push(m) });
    expect(r.kind).toBe('skipped');
    expect(repo.rows).toHaveLength(0);
    expect(logs).toEqual([expect.stringMatching(/stock 1 doc 1: skipped, unsupported bank XBRL: no owners' profit concept on a consolidated filing/)]);
  });
});

describe('March filings: the 3-month reporting period, not the fiscal year (night 26 Oct, 8 skips)', () => {
  const bel = xml('bel-q4fy26-consolidated.xml');
  // the year-to-date (FourD) DateOfStart/End facts moved before the quarter (OneD) ones, as a filing may order them
  const ytdFirst = (() => {
    const ytd = /\s*<in-capmkt:DateOfStartOfReportingPeriod contextRef="FourD">[^]*?<in-capmkt:DateOfEndOfReportingPeriod contextRef="FourD">[^<]*<\/in-capmkt:DateOfEndOfReportingPeriod>/.exec(bel)![0];
    return bel.replace(ytd, '').replace('<in-capmkt:DateOfStartOfReportingPeriod contextRef="OneD">', `${ytd.trim()}\n  <in-capmkt:DateOfStartOfReportingPeriod contextRef="OneD">`);
  })();

  it('a file whose first DateOfStart fact is the fiscal year still reads the Jan–Mar quarter, same numbers as before', () => {
    expect(ytdFirst.indexOf('contextRef="FourD">2025-04-01')).toBeLessThan(ytdFirst.indexOf('contextRef="OneD">2026-01-01'));
    const a = asResults(parseResultsXbrl(ytdFirst));
    const b = asResults(parseResultsXbrl(bel));
    expect([a.periodStart, a.periodEnd]).toEqual(['2026-01-01', '2026-03-31']);
    expect(a.metrics).toEqual(b.metrics);
  });

  it('a file with only the fiscal-year period stays skipped (no Q4 by subtraction)', () => {
    const fyOnly = bel.replace(/<in-capmkt:DateOfStartOfReportingPeriod contextRef="OneD">[^<]*<\/in-capmkt:DateOfStartOfReportingPeriod>\s*<in-capmkt:DateOfEndOfReportingPeriod contextRef="OneD">[^<]*<\/in-capmkt:DateOfEndOfReportingPeriod>/, '');
    expect(parseResultsXbrl(fyOnly)).toEqual({ kind: 'skipped', reason: 'not a quarter: 2025-04-01..2026-03-31' });
  });
});
