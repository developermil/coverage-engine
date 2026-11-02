import { describe, expect, it } from 'vitest';
import { routineReason, TEXT_RULES, type QualSignal } from '../src/signals/qual.ts';

// S45 / D118: quotes from the Mon 2 Nov live digest (analyst-bfsi-01), each tagged with the label the model gave it
const q = (type: QualSignal['type'], evidence_quote: string, direction: QualSignal['direction'] = 'positive'): QualSignal => ({ type, direction, severity: 3, summary: 's', evidence_page: 5, evidence_quote });
const BANK = 'Private Sector Bank';
const code = (s: QualSignal, sector: string | null = BANK) => routineReason(s, sector)?.split(':')[0] ?? null;

describe('D118: wrong labels on the 2 Nov cards retire with a reason code (kept rules R-Q, R-A, R-N)', () => {
  it('R-Q a question, any type (PAYTM tone_shift)', () => {
    const quote = 'when contribution margin goes down, there is a drag on EBITDA as well, of course, in that quarter, right?';
    expect(code(q('tone_shift', quote, 'negative'))).toBe('R-Q');
    expect(code(q('demand_inflection', 'is demand now turning for the first time?'))).toBe('R-Q');
    expect(code(q('guidance_up', 'so you have raised guidance to 18%?"</br>'))).toBe('R-Q');
    expect(code(q('new_segment', 'will the new gold loan business need more capital?'))).toBe('R-Q');
  });

  it.each(['MUTHOOTFIN', 'BANKBARODA'])('R-A auditor_flag on an unmodified conclusion: %s', () => {
    expect(code(q('auditor_flag', 'Our conclusion on the Statement is not modified in respect of the above matter.', 'neutral'))).toBe('R-A');
    expect(code(q('auditor_flag', 'Our opinion is unmodified in respect of this matter.', 'neutral'))).toBe('R-A');
  });

  it('R-N new_segment on a subsidiary amalgamation (MUTHOOTFIN)', () => {
    const quote = 'approved the scheme of amalgamation amongst Muthoot Money Limited (a wholly owned subsidiary of the Company) and the Company';
    expect(code(q('new_segment', quote), 'Non Banking Financial Company (NBFC)')).toBe('R-N');
    expect(code(q('new_segment', 'the Board approved the merger of its subsidiary into the Company'))).toBe('R-N');
    expect(code(q('new_segment', 'a scheme of arrangement between the Company and its subsidiaries'))).toBe('R-N');
  });

  it('three rule codes are kept (R-G and R-T failed the eval gate)', () => expect(TEXT_RULES).toEqual(['R-Q', 'R-A', 'R-N']));
});

describe('D118: right labels stay', () => {
  it('2 Nov keeps: INDUSINDBK demand_inflection and capex_cycle, BANKBARODA new_segment', () => {
    expect(code(q('demand_inflection', 'micro-loan business returned to growth after nearly eight quarters of decline'))).toBeNull();
    expect(code(q('capex_cycle', 'With business momentum picking up, we plan to add 100+ bank branches in H2'))).toBeNull();
    expect(code(q('new_segment', 'commenced its NBFC-ND-ICC operations'), 'Public Sector Bank')).toBeNull();
  });

  it('R-G and R-T were dropped (D118 eval gate): the 2 Nov guidance_up and tone_shift quotes that are not questions stay', () => {
    for (const quote of ["we'll still expand absolute EBITDA", '2.5 bps would give you something slightly more than 700 crores', 'we would look at recouping the drop ... over the next 2 quarters', 'we can operate the bank at 55% cost-income ratio'])
      expect(code(q('guidance_up', quote)), quote).toBeNull();
    for (const quote of ['Pursuant to the settlement agreement, the proceedings against the Bank in ... ADGM', 'estimated an additional benefit of 1%, including statutory benefits', 'some uptick in deposit rates is likely in the second half'])
      expect(code(q('tone_shift', quote, 'neutral')), quote).toBeNull();
  });

  it('R-A: qualified, adverse, disclaimer and material uncertainty stay', () => {
    for (const quote of [
      'Our conclusion is qualified in respect of the provisioning for the loans described in Note 6.',
      'The auditor issued an adverse conclusion on the accounts of the subsidiary for the year',
      'We do not express a conclusion; a disclaimer of conclusion is given on the Statement.',
      'Material uncertainty related to going concern; our conclusion is not modified in respect of this matter.',
    ]) expect(code(q('auditor_flag', quote, 'negative')), quote).toBeNull();
  });

  it('R-N: a new business, or a merger with no subsidiary, stays', () => {
    expect(code(q('new_segment', 'the Company has launched a new gold loan business in the southern states'))).toBeNull();
    expect(code(q('new_segment', 'the Board approved the merger with XYZ Finance Limited, a listed peer, to enter housing finance'))).toBeNull();
  });

  it('a question mark inside a quote, not at its end, is not a question', () => {
    expect(code(q('tone_shift', 'the question was why? and our answer is that stress is lower than last quarter now'))).toBeNull();
    expect(code(q('auditor_flag', 'the auditor asked why? and then reviewed the provisioning for the quarter', 'negative'))).not.toBe('R-Q');
  });
});
