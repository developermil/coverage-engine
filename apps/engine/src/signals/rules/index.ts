import type { StoredMetricName } from '../../metrics/repo.ts';
import type { SignalsConfig } from '../pat-surprise.ts';
import { AssetQualityShiftRule } from './asset-quality-shift.ts';
import { DebtChangeRule } from './debt-change.ts';
import { MarginShiftRule } from './margin-shift.ts';
import { NiiShiftRule } from './nii-shift.ts';
import { PatSurpriseRule } from './pat-surprise.ts';
import { PeReratingRule } from './pe-rerating.ts';
import type { QuantRule } from './types.ts';

/** B-13a (D45): the MVP quant rules, thresholds from config/signals.yaml. */
export function quantRules(cfg: SignalsConfig): QuantRule[] {
  return [
    new PatSurpriseRule(cfg.pat_surprise),
    new MarginShiftRule(cfg.margin_shift),
    new DebtChangeRule(cfg.debt_change),
    new PeReratingRule(cfg.pe_rerating),
    new NiiShiftRule(cfg.nii_shift),
    new AssetQualityShiftRule(cfg.asset_quality_shift),
  ];
}

/** The metric names the rules read; the signals stage loads only these. */
export const RULE_INPUTS: StoredMetricName[] = ['pat_owners', 'revenue_from_operations', 'ebitda', 'total_borrowings', 'equity_owners', 'pe_ttm', 'nii', 'gnpa_pct', 'nnpa_pct'];
