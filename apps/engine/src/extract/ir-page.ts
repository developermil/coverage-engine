/**
 * D106 (amends D23, Milind 29 Oct S37): a transcript link letter that prints only a company IR page gets one fetch of that
 * page and at most one more of a PDF it links to, on the page's own host, whose URL or link text names a transcript and the
 * call's quarter or date. No further hops, never an exchange host. The fetching is the links stage's job.
 */

const EXCHANGE = /(^|\.)(bseindia\.com|nseindia\.com|sebi\.gov\.in|nsdl\.co\.in|cdslindia\.com|mca\.gov\.in)$/i;
const NAMES_TRANSCRIPT = /transcript|analyst[\s_-]*call|earnings?[\s_-]*call|con(ference)?[\s_-]*call/i;
const NOT_TRANSCRIPT = /intimation|invit|audio|recording|presentation|schedule/i;
const IR_WORDS = /investor|result|financial|transcript|qfr/i;
/** Days before the filing in which the call date may lie (the date printed in a file name, e.g. `_20260722`). */
const CALL_DAYS = 10;

const toUrl = (u: string) => {
  try {
    return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`);
  } catch {
    return null;
  }
};

/**
 * The IR page to fetch from a letter's company URLs (printed or annotated): a non-exchange http(s) URL with a path, not a
 * bare host, not cut by the layout (ending in '-'), not a PDF or audio file. Several: the first whose path names investors
 * or results, else the first. A `www.` URL is read as https.
 */
export function irPageUrl(urls: string[]): string | null {
  const pages = urls
    .map(toUrl)
    .filter((u): u is URL => u !== null && !EXCHANGE.test(u.hostname) && u.pathname.replace(/\/+$/, '') !== '' && !u.pathname.endsWith('-') && !/\.(pdf|mp3|m4a|wav|aac)$/i.test(u.pathname));
  const seen = new Set<string>();
  const unique = pages.filter((u) => {
    const key = `${u.host}${u.pathname}${u.search}`;
    return !seen.has(key) && seen.add(key);
  });
  return (unique.find((u) => IR_WORDS.test(u.pathname)) ?? unique[0])?.href ?? null;
}

/** The quarter the call is about: the last quarter ended before the filing (Indian FY, April–March; fy = its end year mod 100). */
export function callQuarter(filedAt: Date): { q: number; fy: number } {
  const ist = new Date(filedAt.getTime() + 5.5 * 3_600_000);
  const m = ist.getUTCMonth(); // 0 = Jan
  const y = ist.getUTCFullYear();
  if (m <= 2) return { q: 3, fy: y % 100 }; // Jan–Mar: Oct–Dec quarter, FY ending this March
  if (m <= 5) return { q: 4, fy: y % 100 };
  if (m <= 8) return { q: 1, fy: (y + 1) % 100 };
  return { q: 2, fy: (y + 1) % 100 };
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Call-date tokens a file name or link text may carry: YYYYMMDD, DDMMYYYY, DD-MM-YYYY, DD.MM.YYYY, for the CALL_DAYS before filing. */
function dateTokens(filedAt: Date): string[] {
  const out: string[] = [];
  for (let i = 0; i <= CALL_DAYS; i++) {
    const d = new Date(filedAt.getTime() + 5.5 * 3_600_000 - i * 86_400_000);
    const [yy, mm, dd] = [d.getUTCFullYear(), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())];
    out.push(`${yy}${mm}${dd}`, `${dd}${mm}${yy}`, `${dd}-${mm}-${yy}`, `${dd}.${mm}.${yy}`);
  }
  return out;
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ');

/**
 * From the fetched IR page, the one transcript PDF of the call: a link whose path ends in .pdf (or a Liferay .pdf/<id>), on the page's own host (as
 * served, after redirects), whose URL or link text names a transcript (not an intimation, audio or deck) and the call's
 * quarter (`Q2FY27`, `Q2 FY 2027`, …) or a call date in the 10 days before filing. Exactly one, else none with the reason.
 */
export function irTranscriptPdf(html: string, pageUrl: string, filedAt: Date): { kind: 'pdf'; url: string } | { kind: 'none'; reason: string } {
  const page = new URL(pageUrl);
  const { q, fy } = callQuarter(filedAt);
  const quarter = new RegExp(String.raw`Q\s*[-_]?\s*${q}\s*[-_]?\s*FY\s*[-_]?\s*(?:20)?${pad(fy)}(?!\d)`, 'i');
  const dates = dateTokens(filedAt);
  const found = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]{0,400}?)<\/a>/gi)) {
    let url: URL;
    try {
      url = new URL(decode(m[1]!), page);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || url.host !== page.host || !/\.pdf(\/[^/]+)?$/i.test(url.pathname)) continue; // Liferay: a .pdf segment + one more (as link-letter isPdf)
    const name = `${safeDecode(url.pathname.replace(/\+/g, ' '))} ${decode(m[2]!.replace(/<[^>]*>/g, ' '))}`;
    if (!NAMES_TRANSCRIPT.test(name) || NOT_TRANSCRIPT.test(name)) continue;
    if (quarter.test(name) || dates.some((d) => name.includes(d))) found.add(url.href);
  }
  const label = `Q${q}FY${pad(fy)}`;
  if (found.size === 1) return { kind: 'pdf', url: [...found][0]! };
  if (found.size === 0) return { kind: 'none', reason: `IR page: no transcript PDF for ${label} on ${page.host}` };
  return { kind: 'none', reason: `IR page: ${found.size} transcript PDFs for ${label} on ${page.host}: ${[...found].join(', ')}` };
}
