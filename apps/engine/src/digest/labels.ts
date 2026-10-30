/**
 * D116 (Step 1d): what the analyst sees instead of a rule id. One table; `up`/`down` are used when the direction is known.
 * The direction is read from the signal text our own quant rules write (signals/rules: pct `+31.0 %`, bps `-250 bps`,
 * pp `(-8.0 pp;`), so no payload has to travel in DigestJSON; a text without a sign gets the plain label.
 */
export const SIGNAL_LABEL: Record<string, { label: string; up?: string; down?: string }> = {
  pat_surprise: { label: 'Profit surprise', up: 'Profit surprise up', down: 'Profit surprise down' },
  margin_shift: { label: 'Margin shift', up: 'Margin up', down: 'Margin down' },
  rev_accel: { label: 'Revenue growth change', up: 'Revenue growth faster', down: 'Revenue growth slower' },
  nii_shift: { label: 'NII growth change', up: 'NII growth faster', down: 'NII growth slower' },
  // up = GNPA/NNPA ratio rose = worse
  asset_quality_shift: { label: 'Asset quality shift (GNPA/NNPA)', up: 'Asset quality worse (GNPA/NNPA)', down: 'Asset quality better (GNPA/NNPA)' },
  debt_change: { label: 'Debt change' },
  promoter_change: { label: 'Promoter holding/pledge change' },
  cfo_divergence: { label: 'Cash flow lags profit' },
  pe_rerating: { label: 'Valuation re-rating' },
  guidance_up: { label: 'Guidance raised' },
  guidance_down: { label: 'Guidance cut' },
  tone_shift: { label: 'Management tone shift' },
  demand_inflection: { label: 'Demand turning' },
  capex_cycle: { label: 'Capex cycle' },
  new_segment: { label: 'New business line' },
  auditor_flag: { label: 'Auditor flag' },
  rpt_flag: { label: 'Related-party flag' },
  mgmt_change: { label: 'Top management change' },
};

/** The sign each directional rule writes first in its text (see the rule files). */
const SIGN: Record<string, RegExp> = {
  pat_surprise: /PAT \(owners\) ([+-])/,
  margin_shift: /: ([+-])\d+ bps QoQ/,
  rev_accel: /\((-?)[\d.]+ pp;/,
  nii_shift: /\((-?)[\d.]+ pp;/,
  asset_quality_shift: /\(([+-])\d+ bps QoQ\)/,
};

function direction(ruleId: string, text: string): 'up' | 'down' | null {
  const m = SIGN[ruleId]?.exec(text);
  if (!m) return null;
  return m[1] === '-' ? 'down' : 'up';
}

export function signalLabel(s: { ruleId: string; text: string }): string {
  const l = SIGNAL_LABEL[s.ruleId];
  if (!l) return s.ruleId;
  const dir = direction(s.ruleId, s.text);
  return (dir && l[dir]) || l.label;
}

export const KIND_TEXT = { quant: 'numbers', qual: 'text' } as const;

/** "9.1 (bar 5)": one decimal for display; ranking keeps the exact value. */
export const scoreText = (score: number, bar: number) => `${score.toFixed(1)} (bar ${bar})`;

/** The "How to read this digest" box, top of the full email and the PDF (Milind 30 Oct, exact text). */
export const LEGEND = [
  'Each card is a stock whose filings moved this week. Score = how strongly: each signal counts severity (1–5) × freshness (1.0 if filed today, 0.5 at 7 days, 0 after 7 days); only the strongest signal of each type counts, top 3 types add up. A card needs score 5 or any severity-5 signal.',
  'Numbers signals (from XBRL, never AI) and text signals (AI-read, kept only if the quote is found word for word on that page; every quote has a page link).',
  'Scenarios are qualitative bull/base/bear, no price targets. Checklist = your 6 questions answered from the filing.',
];

export const SHORT_LEGEND = 'How to read the score: see the first page of the PDF. Score 5+ = card.';
