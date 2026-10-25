import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const pos = z.number().positive();
const SignalsConfig = z.object({
  pat_surprise: z.object({ up: pos, down: z.number().negative() }),
  margin_shift: z.object({ bps: pos }),
  debt_change: z.object({ half_on_half: pos, de_cross: pos }),
  pe_rerating: z.object({ sigma: pos, years: pos, min_points: z.number().int().positive() }),
  nii_shift: z.object({ shift_pp: pos }),
  asset_quality_shift: z.object({ gnpa_bps: pos, nnpa_bps: pos }),
  rev_accel: z.object({ accel_pp: pos }),
  promoter_change: z.object({ holding_pp: pos }),
  cfo_divergence: z.object({ ratio: pos, halves: z.number().int().positive() }),
});
export type SignalsConfig = z.infer<typeof SignalsConfig>;

const DEFAULT_PATH = new URL('../../../../config/signals.yaml', import.meta.url);

export function loadSignalsConfig(path: URL | string = DEFAULT_PATH): SignalsConfig {
  const r = SignalsConfig.safeParse(parse(readFileSync(path, 'utf8')));
  if (!r.success) throw new Error(`config/signals.yaml: ${z.prettifyError(r.error)}`);
  return r.data;
}

export { PatSurpriseRule } from './rules/pat-surprise.ts';
export type { QuantSignal } from './rules/types.ts';
