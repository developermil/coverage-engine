import { describe, expect, it } from 'vitest';
import { routineReason, type QualSignal } from '../src/signals/qual.ts';

// D102 R3 (precision-s32) as code after the model answers; quotes are the stored predictions of the named rows
const q = (type: QualSignal['type'], direction: QualSignal['direction'], evidence_quote: string): QualSignal => ({ type, direction, severity: 3, summary: 's', evidence_page: 5, evidence_quote });
const kept = (s: QualSignal) => routineReason(s) === null;

describe('R3: routine disclosures dropped', () => {
  it('mgmt_change: an appointment below MD / CEO / CFO / whole-time director / chairman (SHRIRAMFIN ×2)', () => {
    expect(routineReason(q('mgmt_change', 'neutral', 'Appointed Mr. Panakala Raju M as a Chief Software Officer of the Company (Senior Management Person)'))).toMatch(/^routine: appointment/);
    for (const top of ['Managing Director', 'MD and CEO', 'Chief Financial Officer', 'Whole-time Director', 'Chairman', 'Chief Executive Officer'])
      expect(kept(q('mgmt_change', 'neutral', `The Board appointed Mr. X as ${top} of the Bank with effect from today`))).toBe(true);
    expect(kept(q('mgmt_change', 'negative', 'our dear colleague, Kaizad, has requested for an early retirement by end of December.'))).toBe(true);
  });
  it('auditor_flag: "reviewed" with no emphasis of matter / qualified / adverse / disclaimer (BANKBARODA p5)', () => {
    expect(kept(q('auditor_flag', 'neutral', 'The settlement has been reviewed by our statutory auditor, the Central Statutory Auditor, and captured in their audit report.'))).toBe(false);
    expect(kept(q('auditor_flag', 'negative', 'The results were reviewed by the auditors, who issued a qualified conclusion on the provisioning'))).toBe(true);
    expect(kept(q('auditor_flag', 'neutral', 'We draw attention to Note 9 of the Statement regarding carrying of additional impairment allowance amounting to Rs. 100 crores'))).toBe(true);
  });
  it('an accounting-policy change or a re-categorisation application, any type (FEDERALBNK p7, BAJAJHLDNG p5)', () => {
    expect(kept(q('tone_shift', 'neutral', 'the Bank changed its accounting policy, effective April 01, 2025, from Intrinsic Value Method to Fair Value Method for stock options granted to all its employees.'))).toBe(false);
    expect(kept(q('new_segment', 'neutral', 'the company has filed an application to re-categorise the Company into an Unregistered Core Investment Company (C IC) and the same is currently under review by the Reserve Bank of India (RBI).'))).toBe(false);
  });
});
