/**
 * D120: analysts rate a digest's cards by replying to a pre-filled email (they read a PDF, so no buttons). Pure parts:
 * the mailto link, reading one answer, parsing a pasted reply. Nothing here logs; the address is never stored.
 */

export const FEEDBACK_HINT = 'Reply Y (useful) or N (noise) next to cards you have a view on. Blank = no vote.';
export const feedbackSubject = (forDate: string) => `Prebell feedback ${forDate}`;

/** RFC 6068: percent-encoded subject and body, CRLF line breaks. `to` comes from SMTP_USER at render time only. */
export function feedbackMailto(to: string, forDate: string, symbols: string[]): string {
  const body = [FEEDBACK_HINT, '', ...symbols.map((s) => `${s}: `)].join('\r\n');
  return `mailto:${encodeURIComponent(to).replace(/%40/g, '@')}?subject=${encodeURIComponent(feedbackSubject(forDate))}&body=${encodeURIComponent(body)}`;
}

const YES = new Set(['y', 'yes', '+', '👍', 'good', 'useful', 'thumbs up', 'thumbsup', 'thumbs-up']);
const NO = new Set(['n', 'no', '-', '👎', 'bad', 'noise', 'thumbs down', 'thumbsdown', 'thumbs-down']);

/** One answer → Y / N, or null when it is not one of the accepted spellings (never guessed). */
export function readVote(answer: string): 'Y' | 'N' | null {
  const a = answer.normalize('NFC').replace(/\p{Emoji_Modifier}/gu, '').replaceAll(String.fromCodePoint(0xfe0f), '').trim().replace(/\s+/g, ' ').toLowerCase();
  const bare = a.length > 1 ? a.replace(/[.!]+$/, '') : a;
  if (YES.has(bare)) return 'Y';
  if (NO.has(bare)) return 'N';
  return null;
}

/** The digest date from a "Prebell feedback YYYY-MM-DD" subject anywhere in the pasted text. */
export function replyDate(text: string): string | null {
  return /Prebell feedback (\d{4}-\d{2}-\d{2})/i.exec(text)?.[1] ?? null;
}

/** Mail header lines a pasted reply may carry; not symbols. */
const HEADERS = new Set(['subject', 'from', 'to', 'cc', 'bcc', 'sent', 'date', 're', 'fw', 'fwd', 'reply-to']);

export interface ParsedFeedback {
  votes: { symbol: string; vote: 'Y' | 'N'; rawText: string }[];
  unknown: string[]; // lines whose symbol is not a known card symbol
  unreadable: string[]; // lines whose answer is not an accepted spelling (or a repeated symbol)
}

/** Lines "SYMBOL: <answer>"; quoted (">") lines, blank answers and other text are ignored. `known`: the digest's card symbols. */
export function parseFeedback(text: string, known: string[]): ParsedFeedback {
  const knownSet = new Set(known.map((s) => s.toUpperCase()));
  const out: ParsedFeedback = { votes: [], unknown: [], unreadable: [] };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('>')) continue;
    const m = /^([A-Za-z0-9&._-]+)\s*:(.*)$/.exec(line);
    if (!m) continue;
    const symbol = m[1]!.toUpperCase();
    const answer = m[2]!.trim();
    if (HEADERS.has(symbol.toLowerCase()) || !answer) continue;
    if (!knownSet.has(symbol)) {
      out.unknown.push(line);
      continue;
    }
    if (out.votes.some((v) => v.symbol === symbol)) {
      out.unreadable.push(`${line} (second answer for ${symbol})`);
      continue;
    }
    const vote = readVote(answer);
    if (vote) out.votes.push({ symbol, vote, rawText: line });
    else out.unreadable.push(line);
  }
  return out;
}
