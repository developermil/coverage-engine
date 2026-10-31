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

// S43: quotes from the 31 Oct digest (.review/digest-31oct.html)
describe('rpt_flag needs a related party in the quote', () => {
  it('drops the 31 Oct IRDAI commission quotes (IDFCFIRSTB, INDUSINDBK, LTF)', () => {
    for (const quote of [
      'this will definitely reduce our fee income. But we feel that, to a large extent, the impact can be offset by the expected repo increase and the FCNR benefit',
      "the impact on an as-is where is condition will be material.But I think it's too early to talk about how much the impact, etcetera, is because we are not clear on what is the final commission structure.",
      'The paper proposes to rationalise the commission payouts across the board with significant cuts in credit-linked insurance and motor insurance.',
    ]) expect(routineReason(q('rpt_flag', 'negative', quote))).toMatch(/^routine: rpt_flag/);
  });
  it('keeps a related party, RPT, group company, promoter entity, or a subsidiary with a transaction / loan / guarantee', () => {
    for (const quote of [
      'Transactions with related parties were approved by the audit committee',
      'a related-party sale of assets to the sponsor',
      'RPT limits were raised at the meeting',
      'advances to group companies rose in the quarter',
      'fees paid to a promoter entity for brand use',
      'a corporate guarantee given for its subsidiary',
      'a loan to the wholly owned subsidiaries',
      'transactions with a subsidiary',
      "Bajaj Finserv Limited ('Proposed Allottee'), promoter and holding company", // BAJFINANCE, S43 retired it wrongly
      'a loan from the promoter', 'a guarantee given to the holding company', 'allotment of warrants to the promoter', 'a transaction with its holding company',
      'approved the related party transaction with the sponsor', // ICICIAMC
    ]) expect(kept(q('rpt_flag', 'negative', quote))).toBe(true);
  });
  it('a subsidiary alone, or a lower-case "rpt" inside another word, is not enough', () => {
    expect(kept(q('rpt_flag', 'neutral', 'our insurance subsidiary grew premium by 12 per cent'))).toBe(false);
    expect(kept(q('rpt_flag', 'neutral', 'the abrupt fall in fee income this quarter'))).toBe(false);
  });
  it('a promoter or a holding company alone is not enough', () => {
    expect(kept(q('rpt_flag', 'neutral', 'the promoter holding was unchanged in the quarter'))).toBe(false);
    expect(kept(q('rpt_flag', 'neutral', 'the holding company reported higher profit'))).toBe(false);
  });
  it('the rule is on rpt_flag only', () => {
    expect(kept(q('tone_shift', 'negative', 'this will definitely reduce our fee income this year'))).toBe(true);
  });
});

describe('capex_cycle of a BFSI stock must be its own investment', () => {
  const capex = (quote: string) => q('capex_cycle', 'positive', quote);
  const LENDING = [
    'raised capital of 4,000 crore through issuance of 11,23,53,236 equity shares on a preferential basis', // ABCAPITAL
    'we have a credit pipeline of more than Rs. 60,000 crores, which is both domestic and international book and as I said, it is totally secular, it is not only for one sector.', // BANKINDIA
    'almost INR14,000 crores, INR15,000 crores has been funded in the last 3 quarters in the renewable energy.', // MAHABANK
    'sanctions to infrastructure borrowers rose', 'disbursements to the sector', 'a loan book build-up', 'through a QIP of Rs 500 crore', 'the rights issue closed',
    // S44: still live after S43, should have gone
    'issuance of equity securities', // IDFCFIRSTB
    'not exceeding Rs. 5,000 crores in one or more tranches', // CHOLAFIN
    'strengthen its capital buffers', // YESBANK
    'growth across capex, project finance', // AXISBANK
    'private capex', // MAHABANK
    'our capital adequacy stays above the requirement', 'corporate capex is picking up',
  ];
  const OWN = [
    'With business momentum picking up, we plan to add 100+ bank branches in H2, expanding into underpenetrated geographies and reaccelerating growth in select markets where expansion had previously been moderated.', // INDUSINDBK
    '2,700-2,800 Gold Loan branches and 520-550 MFI branches', // BAJFINANCE, S43 retired it wrongly
    'we plan to open ~500 branches this year', // LTF
    'adding new branches in tier 2 towns', // CANFINHOME
    'we have said it was about 400 crores on a kind of inward devices count basis, and we expect that to be the same.', // PAYTM
    'we will spend Rs 300 crore on a new core banking technology platform',
  ];
  it.each(['Private Sector Bank', 'Public Sector Bank', 'Other Bank', 'Non Banking Financial Company (NBFC)', 'Housing Finance Company', 'Financial Institution', 'Life Insurance', 'General Insurance', 'Asset Management Company', 'Stockbroking & Allied', 'Financial Technology (Fintech)', 'Investment Company', 'Holding Company'])('%s: lending and capital raising dropped, build-out kept', (sector) => {
    for (const quote of LENDING) expect(routineReason(capex(quote), sector)).toMatch(/^routine: capex_cycle/);
    for (const quote of OWN) expect(routineReason(capex(quote), sector)).toBeNull();
  });
  it('kept for a non-BFSI stock or an unknown sector, and for other types', () => {
    for (const sector of ['Exchange and Data Platform', 'Cement', null, undefined]) for (const quote of LENDING) expect(routineReason(capex(quote), sector)).toBeNull();
    expect(routineReason(q('guidance_up', 'positive', LENDING[1]!), 'Public Sector Bank')).toBeNull();
  });
});
