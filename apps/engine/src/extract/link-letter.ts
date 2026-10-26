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
 * filing is "link only" (no guessing, no crawling). `annotated` = the letter PDF's link-annotation URLs (D61). Fetching it
 * (0.5 req/s per host, honest UA, no further links) is the caller's job.
 */
export function linkLetter(pages: string[], annotated: string[] = []): LinkLetter {
  const text = pages.join('\n');
  if (pages.length > MAX_PAGES && text.length >= MAX_CHARS) return { kind: 'transcript' };
  // A URL the PDF layout wrapped continues on the next line: after a '/', before a '/', or mid-word when the next line is one
  // token ending in .pdf (B-11b: ADANIPORTS and COFORGE letters).
  const joined = text
    .replace(/(https?:\/\/\S*\/)[ \t]*\r?\n[ \t]*(?=\S)/g, '$1')
    .replace(/(https?:\/\/\S+)[ \t]*\r?\n[ \t]*(?=\/\S)/g, '$1')
    .replace(/(https?:\/\/\S+)(?<!\.pdf)[ \t]*\r?\n[ \t]*(\S+\.pdf)[ \t]*(?=\r?\n|$)/gi, '$1$2');
  const urls = [...new Set([...joined.matchAll(/(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi)].map((m) => m[0].replace(/[.,;:]+$/, '')))];
  const company = urls.filter(isCompany);
  const pdfs = company.filter(isPdf);
  // Session-11 Q1: a link annotation counts only as one more candidate; with any annotated company PDF, exactly one candidate
  // (printed or annotated, same URL once) is fetched, else link only. No tie-break by name, no crawling.
  const annotatedAll = annotated.map(unwrapSafeLink).filter((u) => /^https?:\/\//i.test(u) && isCompany(u) && !isSafeLink(u));
  const annotatedPdfs = annotatedAll.filter(isPdf);
  if (annotatedPdfs.length) {
    const seen = new Set<string>();
    // A printed URL the layout cut mid-token (FEDERALBNK #855: `….pdf/5360` + newline + `f0c3-…`) is a prefix of its annotation.
    const whole = pdfs.filter((u) => !annotatedPdfs.some((a) => a.length > u.length && a.startsWith(u)));
    const candidates = [...whole, ...annotatedPdfs].filter((u) => {
      const key = new URL(u).href;
      return !seen.has(key) && seen.add(key);
    });
    if (candidates.length === 1) return { kind: 'link', url: candidates[0]! };
    return { kind: 'link_only', reason: `${candidates.length} candidate PDF URLs (printed or annotated)`, urls: candidates };
  }
  if (pdfs.length === 1) return { kind: 'link', url: pdfs[0]! };
  const named = pdfs.filter((u) => /transcript/i.test(new URL(u).pathname));
  if (named.length === 1) return { kind: 'link', url: named[0]! };
  if (pdfs.length > 1) return { kind: 'link_only', reason: `${pdfs.length} PDF URLs, ${named.length ? 'more than one names' : 'none names'} a transcript`, urls: pdfs };
  const listed = [...new Set([...company, ...annotatedAll])];
  // Session-12 Q2: an audio-only letter (COFORGE 28 Jul .mp3) says so first, so the P1 audio work can grep for it.
  const audio = listed.map(audioExt).find((e) => e !== undefined);
  return { kind: 'link_only', reason: `${audio ? `audio only (.${audio}): ` : ''}no PDF URL on the company domain`, urls: listed };
}

function audioExt(u: string): string | undefined {
  try {
    return /\.(mp3|m4a|wav|aac)$/i.exec(new URL(u.startsWith('www.') ? `https://${u}` : u).pathname)?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

function isCompany(u: string): boolean {
  try {
    return !NOT_COMPANY.test(new URL(u.startsWith('www.') ? `https://${u}` : u).hostname);
  } catch {
    return false;
  }
}
/** A path ending in .pdf, or (Liferay, session-25 answer 2) a .pdf segment followed by exactly one more segment. */
const isPdf = (u: string) => /^https?:\/\//i.test(u) && /\.pdf(\/[^/]+)?$/i.test(new URL(u).pathname);

/**
 * An Outlook SafeLinks wrapper (a company employee pasted the link from their mail) names the real URL in its `url` query
 * parameter; it is decoded here, never requested, and the rest of the wrapper (it carries the sender's mailbox) is dropped.
 */
const isSafeLink = (u: string) => /(^|\.)safelinks\.protection\.outlook\.com$/i.test(new URL(u).hostname);
function unwrapSafeLink(u: string): string {
  try {
    const url = new URL(u);
    return isSafeLink(u) ? (url.searchParams.get('url') ?? u) : u;
  } catch {
    return u;
  }
}
