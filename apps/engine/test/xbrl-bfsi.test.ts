import { describe, expect, it } from 'vitest';
import { MemoryMetricRepo } from '../src/metrics/memory-repo.ts';
import { ingestXbrl } from '../src/metrics/ingest.ts';
import { parseResultsXbrl, type XbrlResults } from '../src/xbrl/parse.ts';

// B-07c (offline part): bank / NBFC / insurer results XBRL are routed to the BFSI parser, not skipped. The concept names
// below are the parser's candidates; they are checked against 6 real filings in B-07c's network step.

const asResults = (r: ReturnType<typeof parseResultsXbrl>): XbrlResults => {
  if (r.kind !== 'results') throw new Error(`skipped: ${r.reason}`);
  return r;
};

/** A minimal results instance for the quarter Jul–Sep 2026: facts on the quarter context (Q) or the period-end instant (I). */
function instance(o: { header: string; schema?: string; quarter?: Record<string, string>; instant?: Record<string, string>; nature?: string }): string {
  const fact = (ctx: string) => ([k, v]: [string, string]) => `<in-bse-fin:${k} contextRef="${ctx}" unitRef="INR" decimals="-5">${v}</in-bse-fin:${k}>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<!--${o.header}-->
<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance" xmlns:link="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:in-bse-fin="http://www.bseindia.com/xbrl/fin">
<link:schemaRef xlink:type="simple" xlink:href="${o.schema ?? 'Ind-AS_entry_point_2020-03-31.xsd'}"/>
<xbrli:context id="Q"><xbrli:entity><xbrli:identifier scheme="http://www.bseindia.com">500180</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:startDate>2026-07-01</xbrli:startDate><xbrli:endDate>2026-09-30</xbrli:endDate></xbrli:period></xbrli:context>
<xbrli:context id="I"><xbrli:entity><xbrli:identifier scheme="http://www.bseindia.com">500180</xbrli:identifier></xbrli:entity><xbrli:period><xbrli:instant>2026-09-30</xbrli:instant></xbrli:period></xbrli:context>
<in-bse-fin:DateOfStartOfReportingPeriod contextRef="Q">2026-07-01</in-bse-fin:DateOfStartOfReportingPeriod>
<in-bse-fin:DateOfEndOfReportingPeriod contextRef="Q">2026-09-30</in-bse-fin:DateOfEndOfReportingPeriod>
<in-bse-fin:NatureOfReportStandaloneConsolidated contextRef="Q">${o.nature ?? 'Consolidated'}</in-bse-fin:NatureOfReportStandaloneConsolidated>
<in-bse-fin:LevelOfRounding contextRef="Q">Crores</in-bse-fin:LevelOfRounding>
${Object.entries(o.quarter ?? {}).map(fact('Q')).join('\n')}
${Object.entries(o.instant ?? {}).map(fact('I')).join('\n')}
</xbrli:xbrl>`;
}

const BANK = {
  header: 'FRBanking',
  quarter: {
    InterestEarned: '850000000000',
    InterestExpended: '540000000000',
    ProfitOrLossAttributableToOwnersOfParent: '180000000000',
    DilutedEarningsPerShareAfterExtraordinaryItems: '23.5',
    PercentageOfGrossNpa: '0.0133',
    PercentageOfNpa: '0.0042',
  },
};
const NBFC = {
  header: 'FRIndAs',
  quarter: {
    InterestIncome: '170000000000',
    RevenueFromOperations: '190000000000',
    FinanceCosts: '65000000000',
    Expenses: '140000000000',
    DepreciationDepletionAndAmortisationExpense: '1500000000',
    ProfitOrLossAttributableToOwnersOfParent: '45000000000',
    DilutedEarningsLossPerShareFromContinuingAndDiscontinuedOperations: '7.2',
    GrossStageThreeAssetsPercentage: '0.0106',
    NetStageThreeAssetsPercentage: '0.0046',
  },
};
const INSURER = {
  header: 'FRInsurance',
  quarter: { PremiumEarnedNet: '220000000000', GrossPremiumIncome: '240000000000', ProfitOrLossAttributableToOwnersOfParent: '6000000000' },
};

describe('BFSI XBRL parser (B-07c, offline)', () => {
  it('a bank filing is routed to the BFSI parser: pat_owners, nii (computed), gnpa_pct and nnpa_pct as fractions; no EBITDA', () => {
    const r = asResults(parseResultsXbrl(instance(BANK)));
    expect(r).toMatchObject({ sector: 'bank', basis: 'consolidated', periodStart: '2026-07-01', periodEnd: '2026-09-30' });
    expect(r.metrics.pat_owners).toEqual({ value: 180000000000, unit: 'INR', method: 'xbrl' });
    expect(r.metrics.interest_earned).toEqual({ value: 850000000000, unit: 'INR', method: 'xbrl' });
    expect(r.metrics.interest_expended).toEqual({ value: 540000000000, unit: 'INR', method: 'xbrl' });
    expect(r.metrics.nii).toEqual({ value: 310000000000, unit: 'INR', method: 'computed' });
    expect(r.metrics.gnpa_pct).toEqual({ value: 0.0133, unit: 'fraction', method: 'xbrl' });
    expect(r.metrics.nnpa_pct).toEqual({ value: 0.0042, unit: 'fraction', method: 'xbrl' });
    expect(r.metrics.eps_diluted).toEqual({ value: 23.5, unit: 'INR/share', method: 'xbrl' });
    expect(r.metrics.ebitda).toBeUndefined();
  });

  it('an NBFC (Ind-AS Division III) is routed by its header or by the watchlist industry: nii = interest income − finance costs', () => {
    const byHeader = asResults(parseResultsXbrl(instance({ ...NBFC, header: 'FRNBFCIndAs' })));
    const byIndustry = asResults(parseResultsXbrl(instance(NBFC), { industry: 'Housing Finance Company' }));
    for (const r of [byHeader, byIndustry]) {
      expect(r.sector).toBe('nbfc');
      expect(r.metrics.pat_owners?.value).toBe(45000000000);
      expect(r.metrics.nii).toEqual({ value: 105000000000, unit: 'INR', method: 'computed' });
      expect(r.metrics.gnpa_pct).toEqual({ value: 0.0106, unit: 'fraction', method: 'xbrl' });
      expect(r.metrics.nnpa_pct).toEqual({ value: 0.0046, unit: 'fraction', method: 'xbrl' });
      expect(r.metrics.ebitda).toBeUndefined();
    }
    // Without a hint, an Ind-AS filing with InterestIncome stays on the general parser (B-07 Q1 warning).
    const plain = asResults(parseResultsXbrl(instance(NBFC)));
    expect(plain.sector).toBeNull();
    expect(plain.warnings).toEqual([expect.stringContaining('concept InterestIncome on a non-financial format')]);
  });

  it('an insurer is routed by header, schema or premium concept: pat_owners, net_premium_earned, gross_premium', () => {
    for (const x of [instance(INSURER), instance({ ...INSURER, header: 'FRIndAs', schema: 'in-bse-fin-Insurance-2026-01-31.xsd' }), instance({ ...INSURER, header: 'FRIndAs' })]) {
      const r = asResults(parseResultsXbrl(x));
      expect(r.sector).toBe('insurer');
      expect(r.metrics.pat_owners?.value).toBe(6000000000);
      expect(r.metrics.net_premium_earned).toEqual({ value: 220000000000, unit: 'INR', method: 'xbrl' });
      expect(r.metrics.gross_premium).toEqual({ value: 240000000000, unit: 'INR', method: 'xbrl' });
      expect(r.metrics.nii).toBeUndefined();
    }
  });

  const withoutOwnersProfit = () => Object.fromEntries(Object.entries(BANK.quarter).filter(([k]) => k !== 'ProfitOrLossAttributableToOwnersOfParent'));

  it('standalone bank results: profit for the period stands in for pat_owners (no minority interest)', () => {
    const rest = withoutOwnersProfit();
    const r = asResults(parseResultsXbrl(instance({ ...BANK, nature: 'Standalone', quarter: { ...rest, NetProfitLossForThePeriod: '170000000000' } })));
    expect(r).toMatchObject({ sector: 'bank', basis: 'standalone' });
    expect(r.metrics.pat_owners).toEqual({ value: 170000000000, unit: 'INR', method: 'xbrl' });
  });

  it('an unsupported BFSI format (no profit concept) is skipped with a reason, never a wrong number', () => {
    const r = parseResultsXbrl(instance({ ...BANK, quarter: withoutOwnersProfit() }));
    expect(r.kind).toBe('skipped');
    if (r.kind === 'skipped') expect(r.reason).toMatch(/^unsupported bank XBRL: no owners' profit concept on a consolidated filing \(tried /);
  });

  it('an NPA ratio outside 0–1 (filed as percent, not a fraction) is dropped with a warning, not stored (D51)', () => {
    const r = asResults(parseResultsXbrl(instance({ ...BANK, quarter: { ...BANK.quarter, PercentageOfGrossNpa: '1.33' } })));
    expect(r.metrics.gnpa_pct).toBeUndefined();
    expect(r.metrics.nnpa_pct?.value).toBe(0.0042);
    expect(r.warnings).toEqual([expect.stringContaining('gnpa_pct: 1.33 is outside 0–1')]);
  });

  it('ingest writes the bank metric rows (method xbrl, nii computed) instead of skipping', async () => {
    const repo = new MemoryMetricRepo();
    const r = await ingestXbrl({ repo, stockId: 3, sourceDocId: 9, xmls: [instance(BANK)], industry: 'Private Sector Bank' });
    expect(r).toEqual({ kind: 'written', basis: 'consolidated', periodEnd: '2026-09-30', rows: 7 });
    expect(repo.rows.map((x) => [x.metricName, x.method]).sort()).toEqual(
      [['eps_diluted', 'xbrl'], ['gnpa_pct', 'xbrl'], ['interest_earned', 'xbrl'], ['interest_expended', 'xbrl'], ['nii', 'computed'], ['nnpa_pct', 'xbrl'], ['pat_owners', 'xbrl']].sort(),
    );
  });
});
