import type { DocType } from '../sources/types.ts';

/** §2. announcement title/category -> DocType. LLM-triage fallback for OTHER is B-04a (only if needed). */
export interface Classifier {
  classify(title: string, category: string): DocType;
}

// Rules run in order; the first match wins. `category` is BSE "CATEGORYNAME / SUBCATNAME", or NSE's subject (`desc`, B-19).
// Order matters: audio before transcript ("audio transcript" is a recording link), transcript and
// investor material before results (both often quote "financial results" in the title).
const AGM = /annual general meeting|\bagm\b|webcast/i;
// D34: NSE subjects that are never the results filing itself, even when the text quotes "financial results".
const NSE_NOT_RESULTS = /^(press release|change in management)\b/i;
const RULES: { type: DocType; match: (title: string, category: string) => boolean }[] = [
  { type: 'CONCALL_AUDIO', match: (t) => /\b(audio|video)\b|\brecording\b/i.test(t) && !AGM.test(t) },
  { type: 'TRANSCRIPT', match: (t, c) => /earnings call transcript/i.test(c) || (/transcript/i.test(t) && !AGM.test(t)) },
  { type: 'ANNUAL_REPORT', match: (t, c) => /reg\. ?34 ?\(1\) annual report/i.test(c) || (/annual report/i.test(t) && !/web\s*-?\s*link|letter|corrigendum|not registered/i.test(t)) },
  {
    type: 'INVESTOR_PPT',
    match: (t, c) =>
      /investor presentation/i.test(c) ||
      /(investors?|analyst|earnings|web) presentation|investor handout/i.test(t) ||
      // NSE files decks under its analyst-meet subject as "... informed the Exchange about Presentation"; a schedule is not a deck.
      (/^analysts\/institutional investor meet/i.test(c) && /\bpresentation\b/i.test(t) && !/schedule/i.test(t)),
  },
  {
    type: 'RESULTS',
    // D20: every board outcome counts as RESULTS. Generic titles ("Outcome Of Board Meeting") can't be told
    // apart by title; on 40 held-out outcomes labelled from their attachments this is recall 37/37, precision 37/40.
    match: (t, c) =>
      !NSE_NOT_RESULTS.test(c) &&
      (/outcome of board meeting/i.test(c) ||
        (!/intimation|to consider|considering|consideration/i.test(t) &&
          (/^result\b/i.test(c) || (/\bfinancial results\b/i.test(t) && !/subsidiary/i.test(t))))), // a subsidiary's results are not the company's
  },
];

export class RuleClassifier implements Classifier {
  classify(title: string, category: string): DocType {
    return RULES.find((r) => r.match(title, category))?.type ?? 'OTHER';
  }
}
