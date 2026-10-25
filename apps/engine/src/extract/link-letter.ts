/** D23: what a TRANSCRIPT filing's text is: the transcript itself, or a letter pointing to it. */
export type LinkLetter =
  | { kind: 'transcript' }
  | { kind: 'link'; url: string } // the one PDF to fetch (company domain, as printed in the letter)
  | { kind: 'link_only'; reason: string; urls: string[] }; // listed in the footer as "link only"; nothing is fetched

/** D23: a link letter is ≤ 2 pages or < 3,000 characters. */
const MAX_PAGES = 2;
const MAX_CHARS = 3000;
/** Links to these are boilerplate in every letter, never the company's transcript. */
const NOT_COMPANY = /(^|\.)(bseindia\.com|nseindia\.com|sebi\.gov\.in|nsdl\.co\.in|cdslindia\.com|mca\.gov\.in)$/i;

/**
 * D23 (B-11): from a TRANSCRIPT filing's extracted pages, the URL to fetch, if the filing is a link letter. Only a PDF URL on
 * a non-exchange domain printed in the letter is taken; with several, only one whose path names a transcript; otherwise the
 * filing is "link only" (no guessing, no crawling). Fetching it (0.5 req/s per host, honest UA, no further links) is the
 * caller's job.
 */
export function linkLetter(pages: string[]): LinkLetter {
  const text = pages.join('\n');
  if (pages.length > MAX_PAGES && text.length >= MAX_CHARS) return { kind: 'transcript' };
  // A URL the PDF layout wrapped continues on the next line: after a '/', before a '/', or mid-word when the next line is one
  // token ending in .pdf (B-11b: ADANIPORTS and COFORGE letters).
  const joined = text
    .replace(/(https?:\/\/\S*\/)[ \t]*\r?\n[ \t]*(?=\S)/g, '$1')
    .replace(/(https?:\/\/\S+)[ \t]*\r?\n[ \t]*(?=\/\S)/g, '$1')
    .replace(/(https?:\/\/\S+)(?<!\.pdf)[ \t]*\r?\n[ \t]*(\S+\.pdf)[ \t]*(?=\r?\n|$)/gi, '$1$2');
  const urls = [...new Set([...joined.matchAll(/(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi)].map((m) => m[0].replace(/[.,;:]+$/, '')))];
  const company = urls.filter((u) => {
    try {
      return !NOT_COMPANY.test(new URL(u.startsWith('www.') ? `https://${u}` : u).hostname);
    } catch {
      return false;
    }
  });
  const pdfs = company.filter((u) => /^https?:\/\//i.test(u) && /\.pdf$/i.test(new URL(u).pathname));
  if (pdfs.length === 1) return { kind: 'link', url: pdfs[0]! };
  const named = pdfs.filter((u) => /transcript/i.test(new URL(u).pathname));
  if (named.length === 1) return { kind: 'link', url: named[0]! };
  if (pdfs.length > 1) return { kind: 'link_only', reason: `${pdfs.length} PDF URLs, ${named.length ? 'more than one names' : 'none names'} a transcript`, urls: pdfs };
  return { kind: 'link_only', reason: 'no PDF URL on the company domain', urls: company };
}
