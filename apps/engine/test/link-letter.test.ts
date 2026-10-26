import { readFileSync } from 'node:fs';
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

  describe('link annotations in the letter PDF (session-11 Q1)', () => {
    const NAME_ONLY = ['Sub: Transcript of the Earnings Conference Call\nLink: Coforge Limited Conference Call September 14 2026_vf.pdf\nKindly take the same on record.'];
    const CF = 'https://investors.coforge.com/hubfs/Coforge%20Limited%20Conference%20Call%20September%2014%202026_vf.pdf?hsLang=en';
    const safelink = (u: string) => `https://ind01.safelinks.protection.outlook.com/?url=${encodeURIComponent(u)}&data=05%7C02%7Csomeone%40abc.com&reserved=0`;

    it('the one annotated company PDF is the link; an Outlook SafeLinks wrapper is unwrapped without any request', () => {
      expect(linkLetter(NAME_ONLY, ['http://www.coforge.com/', safelink(CF)])).toEqual({ kind: 'link', url: CF });
    });

    it('an annotated audio file, web page, mailto or exchange link is not a candidate: link only, with the annotated URLs', () => {
      const mp3 = 'https://investors.coforge.com/hubfs/Coforge-Audio-Recording-July28-2026.mp3?hsLang=en';
      expect(linkLetter(NAME_ONLY, ['http://www.coforge.com/', mp3, 'mailto:ir@coforge.com', 'https://www.bseindia.com/x.pdf'])).toEqual({
        kind: 'link_only',
        reason: 'audio only (.mp3): no PDF URL on the company domain',
        urls: ['http://www.coforge.com/', mp3],
      });
    });

    it('the printed URL and the same URL annotated (encoded differently) are one candidate; the printed form is kept', () => {
      expect(linkLetter(['Transcript: https://investors.abc.co.in/hubfs/Q1-transcript.pdf'], [safelink('https://investors.abc.co.in/hubfs/Q1-transcript.pdf')])).toEqual({
        kind: 'link',
        url: 'https://investors.abc.co.in/hubfs/Q1-transcript.pdf',
      });
      const cf = 'https://investors.coforge.com/hubfs/Coforge_Q1FY27%20Earnings%20Conference%20Call%20Transcript.pdf';
      expect(linkLetter([`Link: ${cf}`], [cf, cf])).toEqual({ kind: 'link', url: cf }); // COFORGE 29 Jul: printed once, annotated twice
    });

    it('a printed PDF and a different annotated PDF are 2 candidates: link only (exactly one, no tie-break)', () => {
      const l = ['https://www.abc.co.in/ir/Q1-transcript.pdf'];
      expect(linkLetter(l, ['https://www.abc.co.in/ir/Q1-presentation.pdf'])).toEqual({
        kind: 'link_only',
        reason: '2 candidate PDF URLs (printed or annotated)',
        urls: ['https://www.abc.co.in/ir/Q1-transcript.pdf', 'https://www.abc.co.in/ir/Q1-presentation.pdf'],
      });
    });

    it('with no annotations the printed-URL rules are unchanged', () => {
      expect(linkLetter(LETTER, [])).toEqual(linkLetter(LETTER));
    });
  });
});

describe('Liferay document URLs (session-25 answer 2, FEDERALBNK #855)', () => {
  const FED = JSON.parse(readFileSync(new URL('./fixtures/letters/nse-federalbnk-855.json', import.meta.url), 'utf8')) as string[];
  const FULL = 'https://www.federal.bank.in/documents/10180/1152740829/Earnings+Call+Transcript_Q1FY27.pdf/5360f0c3-9d07-091f-f8ad-a8aa21e5c875?t=1784721703642';

  it('a .pdf path segment followed by exactly one more segment is a PDF URL', () => {
    const page = ['Transcript: https://ir.example.com/documents/10180/99/Earnings+Call.pdf/5360f0c3-9d07?t=1 thanks'];
    expect(linkLetter(page)).toEqual({ kind: 'link', url: 'https://ir.example.com/documents/10180/99/Earnings+Call.pdf/5360f0c3-9d07?t=1' });
    expect(linkLetter(['https://ir.example.com/documents/Earnings+Call.pdf/a/b'])).toMatchObject({ kind: 'link_only' });
    expect(linkLetter(['https://ir.example.com/Earnings+Call.pdfx/a'])).toMatchObject({ kind: 'link_only' });
  });

  it('#855 (real page text): the printed URL the layout cut is a prefix of the annotated one, so that one is fetched', () => {
    expect(linkLetter(FED, [FULL])).toEqual({ kind: 'link', url: FULL });
  });
});
