import { XMLParser } from 'fast-xml-parser';
import { detectSector, parseBfsi, type Sector } from './bfsi.ts';

// B-07 (D5): Ind-AS results XBRL from BSE → quarter metrics; bank/NBFC/insurer filings go to ./bfsi.ts (B-07c). Two formats
// share the concept names: Reg 33 (`<!--FRIndAs-->`, in-bse-fin, Main_Ind_As_*.xml) and Integrated Filing (`<!--IFIndAs …-->`,
// in-capmkt, *_IFIndAs.xml).

export type MetricName =
  | 'revenue_from_operations'
  | 'total_expenses'
  | 'depreciation_amortisation'
  | 'finance_costs'
  | 'ebitda'
  | 'pat_owners'
  | 'eps_diluted'
  | 'total_borrowings'
  | 'equity_owners' // D45: equity attributable to owners, balance-sheet quarters only (debt/equity)
  // B-08 valuation inputs
  | 'eps_diluted_fy' // fiscal-year figure, only when the quarter ends the fiscal year (a 4-quarter context ends with it)
  | 'paid_up_equity_capital'
  | 'face_value'
  // B-07c BFSI (D49): lenders and insurers
  | 'interest_earned' // bank
  | 'interest_expended' // bank
  | 'interest_income' // NBFC (Ind-AS Division III)
  | 'nii' // computed: interest earned − expended (bank), interest income − finance costs (NBFC)
  | 'gnpa_pct' // fraction (0.0133 = 1.33 %)
  | 'nnpa_pct'
  | 'net_premium_earned' // insurer (life: NetPremiumIncome)
  | 'gross_premium'
  | 'solvency_ratio' // fraction of the required margin (1.96 = 196 %)
  | 'persistency_13m' // fractions, as filed for the quarter
  | 'persistency_25m'
  | 'persistency_37m'
  | 'persistency_49m'
  | 'persistency_61m'
  | 'conservation_ratio' // fraction (0.879 = 87.90 %), as filed for the quarter
  | 'expenses_of_management_ratio'; // fraction of premium (0.1205 = 12.05 %)

/** Amounts in INR (not the filing's rounding level); EPS in INR per share; ratios as fractions. */
export interface MetricValue {
  value: number;
  unit: 'INR' | 'INR/share' | 'fraction';
  method: 'xbrl' | 'computed';
}

export interface XbrlResults {
  kind: 'results';
  format: 'reg33' | 'integrated_filing' | 'bfsi';
  /** Set when the BFSI parser read it (B-07c); null for the general Ind-AS parser. */
  sector: Sector | null;
  basis: 'consolidated' | 'standalone';
  scripCode: string | null;
  periodStart: string;
  periodEnd: string;
  /** LevelOfRounding as filed (Crores/Lakhs/Millions…), for display only; values are already in INR. */
  rounding: string | null;
  metrics: Partial<Record<MetricName, MetricValue>>;
  /** Metrics the sector needs but its XBRL never carries (insurer APE / VNB): null with the reason, no row (D5). */
  absent?: Record<string, string>;
  /** Parsed anyway, but worth a look (e.g. a financial-looking concept on a non-financial format). */
  warnings: string[];
}

export interface XbrlSkipped {
  kind: 'skipped';
  reason: string;
}

/** Period-duration concepts read from the quarter context. */
export const DURATION: [MetricName, string][] = [
  ['revenue_from_operations', 'RevenueFromOperations'],
  ['total_expenses', 'Expenses'],
  ['depreciation_amortisation', 'DepreciationDepletionAndAmortisationExpense'],
  ['finance_costs', 'FinanceCosts'],
  ['pat_owners', 'ProfitOrLossAttributableToOwnersOfParent'],
  ['eps_diluted', 'DilutedEarningsLossPerShareFromContinuingAndDiscontinuedOperations'],
  ['paid_up_equity_capital', 'PaidUpValueOfEquityShareCapital'],
  ['face_value', 'FaceValueOfEquityShareCapital'],
];
export const PER_SHARE = new Set<MetricName>(['eps_diluted', 'eps_diluted_fy', 'face_value']);

/** Common in NBFC filings but also filed by non-financial companies: warn, don't route (B-07 Q1). */
export const FINANCIAL_LOOKING = ['InterestIncome', 'NetInterestIncome'];

type Fact = { '#text'?: string | number; '@_contextRef'?: string } | string;
type Context = { id: string; start?: string; end?: string; instant?: string; dims: boolean };

const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, trimValues: true });
const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (f: Fact): string => (typeof f === 'string' ? f : String(f['#text'] ?? '')).trim();

/** A 4-quarter (~1 year) period: the year-to-date context of a fiscal-year-end quarter. */
const days4q = (start: string, end: string) => {
  const d = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
  return d >= 360 && d <= 370;
};

/** One results instance, read once: the reporting quarter and its contexts, plus a numeric fact reader. */
export interface Instance {
  header: string;
  schema: string;
  root: Record<string, unknown>;
  periodStart: string;
  periodEnd: string;
  quarter: Set<string>;
  fiscalYear: Set<string>;
  atEnd: Set<string>;
  num: (concept: string, ctx: Set<string>) => number | undefined;
  /** The unitRef of the fact `num` reads ('pure' for ratios). */
  unit: (concept: string, ctx: Set<string>) => string | undefined;
  scripCode: string | null;
  basis: XbrlResults['basis'];
  rounding: string | null;
}

export function readInstance(xml: string): Instance | XbrlSkipped {
  const src = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml; // IFIndAs files start with a BOM
  const header = /<!--([^]*?)-->/.exec(src.slice(0, 2000))?.[1]?.trim() ?? '';
  const root = parser.parse(src).xbrl as Record<string, unknown> | undefined;
  if (!root) return { kind: 'skipped', reason: 'not an XBRL instance' };
  const schema = String((root.schemaRef as Record<string, string> | undefined)?.['@_href'] ?? '');

  const contexts = arr(root.context as Record<string, unknown>[]).map((c): Context => {
    const p = c.period as Record<string, string>;
    return { id: String(c['@_id']), start: p.startDate, end: p.endDate, instant: p.instant, dims: c.scenario !== undefined || (c.entity as Record<string, unknown>).segment !== undefined };
  });
  const facts = (concept: string) => arr(root[concept] as Fact | Fact[] | undefined);
  const first = (concept: string) => {
    const f = facts(concept)[0];
    return f === undefined ? undefined : text(f);
  };

  // Some iXBRL filings (HUL Q1 FY26) omit the period facts; the report-level facts then sit on the quarter context.
  const reportCtx = ['NatureOfReportStandaloneConsolidated', 'TypeOfReportingPeriod']
    .map((c) => facts(c)[0])
    .map((f) => contexts.find((c) => f !== undefined && typeof f !== 'string' && c.id === f['@_contextRef'] && !c.dims && c.start && c.end))
    .find((c) => c !== undefined);
  // March filings carry the period facts twice (quarter OneD and year-to-date FourD), in either order: the 3-month pair wins.
  const periods = facts('DateOfStartOfReportingPeriod').map((f) => {
    const ctx = typeof f === 'string' ? undefined : f['@_contextRef'];
    const end = facts('DateOfEndOfReportingPeriod').find((e) => typeof e !== 'string' && e['@_contextRef'] === ctx);
    return { start: text(f), end: end === undefined ? first('DateOfEndOfReportingPeriod') : text(end) };
  });
  const span = (p: { start?: string; end?: string }) => (Date.parse(p.end ?? '') - Date.parse(p.start ?? '')) / 86_400_000 + 1;
  const period = periods.find((p) => span(p) >= 80 && span(p) <= 100) ?? periods[0];
  const periodStart = period?.start ?? reportCtx?.start;
  const periodEnd = period?.end ?? first('DateOfEndOfReportingPeriod') ?? reportCtx?.end;
  if (!periodStart || !periodEnd) return { kind: 'skipped', reason: 'no reporting period (DateOfStart/EndOfReportingPeriod)' };
  const days = (Date.parse(periodEnd) - Date.parse(periodStart)) / 86_400_000 + 1;
  if (days < 80 || days > 100) return { kind: 'skipped', reason: `not a quarter: ${periodStart}..${periodEnd}` };

  // The quarter context, not the year-to-date one (FourD), and no dimensions (segments, line-item breakdowns).
  const quarter = new Set(contexts.filter((c) => !c.dims && c.start === periodStart && c.end === periodEnd).map((c) => c.id));
  const fiscalYear = new Set(contexts.filter((c) => !c.dims && c.end === periodEnd && c.start && days4q(c.start, periodEnd)).map((c) => c.id));
  const atEnd = new Set(contexts.filter((c) => !c.dims && c.instant === periodEnd).map((c) => c.id));
  const fact = (concept: string, ctx: Set<string>) => facts(concept).find((x) => typeof x !== 'string' && ctx.has(String(x['@_contextRef'])));
  const unit = (concept: string, ctx: Set<string>) => {
    const f = fact(concept, ctx);
    return f === undefined || typeof f === 'string' ? undefined : (f as { '@_unitRef'?: string })['@_unitRef'];
  };
  const num = (concept: string, ctx: Set<string>): number | undefined => {
    const f = fact(concept, ctx);
    if (f === undefined || text(f) === '') return undefined;
    const n = Number(text(f));
    if (!Number.isFinite(n)) throw new Error(`${concept}: not a number "${text(f)}"`);
    return n;
  };

  const entity = arr(root.context as Record<string, Record<string, Fact>>[])[0]?.entity;
  const scripCode = entity?.identifier === undefined ? '' : text(entity.identifier);
  const nature = first('NatureOfReportStandaloneConsolidated') ?? '';
  return {
    header,
    schema,
    root,
    periodStart,
    periodEnd,
    quarter,
    fiscalYear,
    atEnd,
    num,
    unit,
    scripCode: scripCode || null,
    basis: /^consolidated$/i.test(nature) ? 'consolidated' : 'standalone',
    rounding: first('LevelOfRounding') ?? first('LevelOfRoundingUsedInFinancialStatements') ?? null,
  };
}

/** The general Ind-AS metrics (B-07, B-08, D45) of one instance; `ebitda` only when asked (meaningless for lenders, A10). */
export function readIndAsMetrics(inst: Instance, opts: { ebitda: boolean }): XbrlResults['metrics'] {
  const { num, quarter, fiscalYear, atEnd } = inst;
  const metrics: XbrlResults['metrics'] = {};
  for (const [name, concept] of DURATION) {
    const v = num(concept, quarter);
    if (v !== undefined) metrics[name] = { value: v, unit: PER_SHARE.has(name) ? 'INR/share' : 'INR', method: 'xbrl' };
  }
  const epsFy = num('DilutedEarningsLossPerShareFromContinuingAndDiscontinuedOperations', fiscalYear);
  if (epsFy !== undefined) metrics.eps_diluted_fy = { value: epsFy, unit: 'INR/share', method: 'xbrl' };
  // Balance sheet is only filed for Sep/Mar quarters; absent both lines ⇒ metric absent, not 0.
  const nonCurrent = num('BorrowingsNoncurrent', atEnd);
  const current = num('BorrowingsCurrent', atEnd);
  if (nonCurrent !== undefined || current !== undefined) metrics.total_borrowings = { value: (nonCurrent ?? 0) + (current ?? 0), unit: 'INR', method: 'xbrl' };
  const equity = num('EquityAttributableToOwnersOfParent', atEnd);
  if (equity !== undefined) metrics.equity_owners = { value: equity, unit: 'INR', method: 'xbrl' };

  const { revenue_from_operations: rev, total_expenses: exp, finance_costs: fin, depreciation_amortisation: da } = metrics;
  if (opts.ebitda && rev && exp && fin && da) metrics.ebitda = { value: rev.value - exp.value + fin.value + da.value, unit: 'INR', method: 'computed' };
  return metrics;
}

/**
 * Results XBRL → quarter metrics. Bank / NBFC / insurer filings (B-07's detector; `industry` is the watchlist's, for NBFCs that
 * file the general Ind-AS format) go to the BFSI parser (B-07c, D49).
 */
export function parseResultsXbrl(xml: string, opts: { industry?: string } = {}): XbrlResults | XbrlSkipped {
  const inst = readInstance(xml);
  if ('kind' in inst) return inst;
  const sector = detectSector(inst, opts.industry);
  if (sector) return parseBfsi(inst, sector);
  const { header, schema, root, periodStart, periodEnd, scripCode, basis, rounding } = inst;
  // NSE's copies have no header comment; the schema entry point names the format (D51).
  const format = header.startsWith('IFIndAs') || schema.startsWith('in-capmkt') ? 'integrated_filing' : header.startsWith('FRIndAs') || schema.startsWith('Ind-AS_entry_point') ? 'reg33' : null;
  if (!format) return { kind: 'skipped', reason: `unknown XBRL format (header "${header}", schema "${schema}")` };
  const warnings = FINANCIAL_LOOKING.filter((c) => c in root).map((c) => `concept ${c} on a non-financial format "${header || schema}"`);
  return { kind: 'results', format, sector: null, basis, scripCode, periodStart, periodEnd, rounding, metrics: readIndAsMetrics(inst, { ebitda: true }), warnings };
}

/** Consolidated when the company files both; otherwise the one there is. */
export function chooseFiling(filings: XbrlResults[]): XbrlResults | undefined {
  return filings.find((f) => f.basis === 'consolidated') ?? filings[0];
}
