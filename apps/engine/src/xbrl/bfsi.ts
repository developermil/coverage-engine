import { type Instance, type MetricName, readIndAsMetrics, type XbrlResults, type XbrlSkipped } from './parse.ts';

// B-07c (D49): bank / NBFC / insurer results XBRL → quarter metrics. B-07's detector now routes here instead of skipping.
// D51: concept names checked on 5 real NSE filings (HDFCBANK, ICICIBANK, BAJFINANCE, BAJAJHFL, PAYTM, Q3 FY25); first match
// wins, a value that is not found is left out, never guessed. NPA ratios are filed as fractions (unitRef pure, 0.0196 = 1.96 %).

export type Sector = 'bank' | 'nbfc' | 'insurer';

/** Concepts that only appear in bank / insurer formats (NBFCs file InterestEarned too, so it is not one). */
const BANK_CONCEPTS = ['InterestExpended'];
const INSURER_CONCEPTS = ['PremiumEarnedNet', 'NetPremiumEarned', 'GrossPremiumIncome'];
const NBFC_INDUSTRY = /\bNBFC\b|non banking financial|housing finance|financial institution/i;

/** The NBFC (Ind-AS Division III) entry point; banks use banking_entry_point_*, general Ind-AS Ind-AS_entry_point_* (D51). */
const NBFC_SCHEMA = /^in-bse-fin-\d{4}-\d{2}-\d{2}\.xsd$/;

/** Which BFSI parser a filing needs, from its format header, schema, concepts or (for Ind-AS NBFCs) the watchlist industry. */
export function detectSector(inst: Pick<Instance, 'header' | 'schema' | 'root'>, industry?: string): Sector | null {
  const fmt = `${inst.header} ${inst.schema}`;
  const has = (cs: string[]) => cs.some((c) => c in inst.root);
  if (/bank/i.test(fmt) || has(BANK_CONCEPTS)) return 'bank';
  if (/insurance|insurer/i.test(fmt) || has(INSURER_CONCEPTS)) return 'insurer';
  if (/nbfc/i.test(fmt) || NBFC_SCHEMA.test(inst.schema) || (industry !== undefined && NBFC_INDUSTRY.test(industry))) return 'nbfc';
  return null;
}

type Candidates = [MetricName, string[]][];

/** Quarter amounts per sector (INR), first concept found wins. */
const AMOUNTS: Record<Sector, Candidates> = {
  bank: [
    ['interest_earned', ['InterestEarned']],
    ['interest_expended', ['InterestExpended']],
  ],
  nbfc: [['interest_income', ['InterestEarned', 'InterestIncome']]],
  insurer: [
    ['net_premium_earned', ['PremiumEarnedNet', 'NetPremiumEarned']],
    ['gross_premium', ['GrossPremiumIncome']],
  ],
};
/** Profit for the owners (banks: after minority interest and associates). */
const OWNERS = ['ProfitLossAfterTaxesMinorityInterestAndShareOfProfitLossOfAssociates', 'ProfitOrLossAttributableToOwnersOfParent'];
/** A standalone filing has no minority interest, so profit for the period is the same figure; never used on consolidated. */
const PERIOD = ['NetProfitLossForThePeriod', 'ProfitLossForPeriod', 'ProfitLossForThePeriod'];
const EPS = ['DilutedEarningsLossPerShareFromContinuingAndDiscontinuedOperations', 'DilutedEarningsPerShareAfterExtraordinaryItems'];
/** NPA ratios as fractions: banks file the RBI ratios; NBFC Stage 3 names are candidates (none seen in real NBFC XBRL, D52). */
const RATIOS: Candidates = [
  ['gnpa_pct', ['PercentageOfGrossNpa', 'PercentageOfGrossNonPerformingAssets', 'GrossStageThreeAssetsPercentage', 'GrossNpaPercentage']],
  ['nnpa_pct', ['PercentageOfNpa', 'PercentageOfNetNpa', 'PercentageOfNetNonPerformingAssets', 'NetStageThreeAssetsPercentage', 'NetNpaPercentage']],
];

export function parseBfsi(inst: Instance, sector: Sector): XbrlResults | XbrlSkipped {
  const { num, quarter, atEnd } = inst;
  const pick = (concepts: string[], ctx: Set<string>) => concepts.map((c) => num(c, ctx)).find((v) => v !== undefined);
  const warnings: string[] = [];

  // NBFCs file the general Ind-AS statements (Division III); banks and insurers their own formats.
  const metrics: XbrlResults['metrics'] = sector === 'nbfc' ? readIndAsMetrics(inst, { ebitda: false }) : {};
  const consolidated = inst.basis === 'consolidated';
  const pat = pick(OWNERS, quarter) ?? metrics.pat_owners?.value ?? (consolidated ? undefined : pick(PERIOD, quarter));
  if (pat === undefined) {
    const tried = consolidated ? OWNERS : [...OWNERS, ...PERIOD];
    const what = consolidated ? "no owners' profit concept on a consolidated filing" : 'no profit concept';
    return { kind: 'skipped', reason: `unsupported ${sector} XBRL: ${what} (tried ${tried.join(', ')})` };
  }
  metrics.pat_owners = { value: pat, unit: 'INR', method: 'xbrl' };
  const eps = metrics.eps_diluted?.value ?? pick(EPS, quarter);
  if (eps !== undefined) metrics.eps_diluted = { value: eps, unit: 'INR/share', method: 'xbrl' };

  for (const [name, concepts] of AMOUNTS[sector]) {
    const v = pick(concepts, quarter);
    if (v !== undefined) metrics[name] = { value: v, unit: 'INR', method: 'xbrl' };
  }
  const { interest_earned: earned, interest_expended: expended, interest_income: income, finance_costs: fin } = metrics;
  if (earned && expended) metrics.nii = { value: earned.value - expended.value, unit: 'INR', method: 'computed' };
  if (income && fin) metrics.nii = { value: income.value - fin.value, unit: 'INR', method: 'computed' };

  if (sector !== 'insurer') {
    for (const [name, concepts] of RATIOS) {
      const f = pick(concepts, quarter) ?? pick(concepts, atEnd);
      if (f === undefined) continue;
      // HDFCBANK's consolidated file carries 0.00 for both ratios: not reported there, not a 0 % ratio.
      if (f === 0 && consolidated) warnings.push(`${name}: filed as 0 on consolidated (not reported); not stored, standalone used if filed`);
      else if (f < 0 || f > 1) warnings.push(`${name}: ${f} is outside 0–1 (ratios are filed as fractions); not stored`);
      else metrics[name] = { value: f, unit: 'fraction', method: 'xbrl' };
    }
  }
  const { periodStart, periodEnd, scripCode, basis, rounding } = inst;
  return { kind: 'results', format: 'bfsi', sector, basis, scripCode, periodStart, periodEnd, rounding, metrics, warnings };
}
