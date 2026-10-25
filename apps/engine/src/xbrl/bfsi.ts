import { type Instance, type MetricName, readIndAsMetrics, type XbrlResults, type XbrlSkipped } from './parse.ts';

// B-07c (D49): bank / NBFC / insurer results XBRL → quarter metrics. B-07's detector now routes here instead of skipping.
// UNVERIFIED: the concept names are candidates (first match wins) until B-07c's 6 real filings are checked; a value that is
// not found is left out, never guessed. NPA ratios are filed in percent (1.33 = 1.33 %) and stored as fractions.

export type Sector = 'bank' | 'nbfc' | 'insurer';

/** Concepts that only appear in bank / insurer formats. */
const BANK_CONCEPTS = ['InterestEarned'];
const INSURER_CONCEPTS = ['PremiumEarnedNet', 'NetPremiumEarned', 'GrossPremiumIncome'];
const NBFC_INDUSTRY = /\bNBFC\b|non banking financial|housing finance|financial institution/i;

/** Which BFSI parser a filing needs, from its format header, schema, concepts or (for Ind-AS NBFCs) the watchlist industry. */
export function detectSector(inst: Pick<Instance, 'header' | 'schema' | 'root'>, industry?: string): Sector | null {
  const fmt = `${inst.header} ${inst.schema}`;
  const has = (cs: string[]) => cs.some((c) => c in inst.root);
  if (/bank/i.test(fmt) || has(BANK_CONCEPTS)) return 'bank';
  if (/insurance|insurer/i.test(fmt) || has(INSURER_CONCEPTS)) return 'insurer';
  if (/nbfc/i.test(fmt) || (industry !== undefined && NBFC_INDUSTRY.test(industry))) return 'nbfc';
  return null;
}

type Candidates = [MetricName, string[]][];

/** Quarter amounts per sector (INR), first concept found wins. */
const AMOUNTS: Record<Sector, Candidates> = {
  bank: [
    ['interest_earned', ['InterestEarned']],
    ['interest_expended', ['InterestExpended']],
  ],
  nbfc: [['interest_income', ['InterestIncome']]],
  insurer: [
    ['net_premium_earned', ['PremiumEarnedNet', 'NetPremiumEarned']],
    ['gross_premium', ['GrossPremiumIncome']],
  ],
};
/** Profit for the owners; a standalone filing has no minority interest, so profit for the period is the same figure. */
const PROFIT = ['ProfitOrLossAttributableToOwnersOfParent', 'NetProfitLossForThePeriod', 'ProfitLossForPeriod', 'ProfitLossForThePeriod'];
const EPS = ['DilutedEarningsLossPerShareFromContinuingAndDiscontinuedOperations', 'DilutedEarningsPerShareAfterExtraordinaryItems'];
/** NPA ratios in percent: banks file the RBI ratios, NBFCs the Stage 3 (credit-impaired) ratios. */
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
  const pat = metrics.pat_owners?.value ?? pick(PROFIT, quarter);
  if (pat === undefined) return { kind: 'skipped', reason: `unsupported ${sector} XBRL: no profit concept (tried ${PROFIT.join(', ')})` };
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
      const pct = pick(concepts, quarter) ?? pick(concepts, atEnd);
      if (pct === undefined) continue;
      if (pct < 0 || pct > 100) warnings.push(`${name}: ${pct} % is outside 0–100 %; not stored`);
      else metrics[name] = { value: Number((pct / 100).toPrecision(12)), unit: 'fraction', method: 'xbrl' };
    }
  }
  const { periodStart, periodEnd, scripCode, basis, rounding } = inst;
  return { kind: 'results', format: 'bfsi', sector, basis, scripCode, periodStart, periodEnd, rounding, metrics, warnings };
}
