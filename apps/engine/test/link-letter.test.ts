import { describe, expect, it } from 'vitest';
import { linkLetter } from '../src/extract/link-letter.ts';

const LETTER = [
  `Date: October 22, 2026
To, BSE Limited, Phiroze Jeejeebhoy Towers, Dalal Street, Mumbai 400001. Scrip Code: 500180
National Stock Exchange of India Limited, Exchange Plaza, Bandra (E), Mumbai. Symbol: HDFCBANK
Sub: Transcript of the Earnings Conference Call for the quarter ended September 30, 2026
Further to our letter dated October 18, 2026, the transcript of the earnings call is available on the Bank's website at
https://www.hdfcbank.com/content/dam/hdfcbank/investor/2026/Q2FY27-Earnings-Call-Transcript.pdf
This is also available at https://www.bseindia.com/corporates/ann.html and www.nseindia.com.
Kindly take the same on record. For HDFC Bank Limited, Company Secretary`,
];

describe('D23 transcript link letters (B-11)', () => {
  it('a short TRANSCRIPT letter yields the one PDF URL on the company\'s own domain (exchange and SEBI links ignored)', () => {
    expect(linkLetter(LETTER)).toEqual({ kind: 'link', url: 'https://www.hdfcbank.com/content/dam/hdfcbank/investor/2026/Q2FY27-Earnings-Call-Transcript.pdf' });
  });

  it('a long transcript (> 2 pages and ≥ 3,000 chars) is not a link letter, even if it prints a URL', () => {
    const page = `Moderator: Ladies and gentlemen, good day. ${'Management remarks on deposits and loan growth. '.repeat(30)} https://www.x.com/a.pdf`;
    expect(linkLetter([page, page, page])).toEqual({ kind: 'transcript' });
  });

  it('a letter with only a web page link (no PDF) is "link only" for the footer, and nothing is fetched', () => {
    const l = LETTER[0]!.replace('/2026/Q2FY27-Earnings-Call-Transcript.pdf', '/investor-relations.html');
    expect(linkLetter([l])).toEqual({ kind: 'link_only', reason: 'no PDF URL on the company domain', urls: ['https://www.hdfcbank.com/content/dam/hdfcbank/investor/investor-relations.html'] });
  });

  it('several company PDFs: the one that names a transcript wins; if none does, it is "link only" (no guessing)', () => {
    const two = LETTER[0]!.replace('This is also', 'Audio: https://www.hdfcbank.com/q2-audio.pdf. This is also');
    expect(linkLetter([two])).toMatchObject({ kind: 'link', url: expect.stringContaining('Transcript.pdf') });
    const unnamed = `Sub: Transcript. Files at https://www.abc.co.in/a1.pdf and https://www.abc.co.in/b2.pdf`;
    expect(linkLetter([unnamed])).toMatchObject({ kind: 'link_only', reason: '2 PDF URLs, none names a transcript' });
  });

  it('trailing punctuation and line-wrapped URLs are handled; the URL is kept as printed (http stays http)', () => {
    const wrapped = 'Sub: Transcript available at http://investors.abc.co.in/pdf/\nQ2-transcript.pdf.';
    expect(linkLetter([wrapped])).toEqual({ kind: 'link', url: 'http://investors.abc.co.in/pdf/Q2-transcript.pdf' });
  });

  // B-11b: wraps seen in real BSE letters (ce_b19, Q1 FY27), text as unpdf extracts it
  it('a URL wrapped before a "/" (ADANIPORTS, 3 Aug 2026) is joined', () => {
    const l = 'please find below web link of\ntranscript of the Earnings Call.\nhttps://www.adaniports.com/-\n/media/project/ports/investor/transcripts/transcript.pdf\nKindly take the above on your records.';
    expect(linkLetter([l])).toEqual({ kind: 'link', url: 'https://www.adaniports.com/-/media/project/ports/investor/transcripts/transcript.pdf' });
  });

  it('a URL wrapped mid-word when the next line is one token ending in .pdf (COFORGE, 29 Jul 2026) is joined', () => {
    const l = 'is available at the below link:\nLink:https://investors.coforge.com/hubfs/Coforge_Q1FY27%20Earnings%20Conference%20Call%20T\nranscript.pdf\nYou are requested to take note of the same.';
    expect(linkLetter([l])).toEqual({ kind: 'link', url: 'https://investors.coforge.com/hubfs/Coforge_Q1FY27%20Earnings%20Conference%20Call%20T' + 'ranscript.pdf' });
    // a next line that is a sentence, not one .pdf token, is not glued on
    expect(linkLetter(['Link: https://www.abc.co.in/ir/calls\nTranscript.pdf is attached.'])).toMatchObject({ kind: 'link_only' });
  });
});
