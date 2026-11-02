import { z } from 'zod';

/** spec §5 qualitative types; always checked in code, whatever the prompt file says (spec §4 CoreSignalsSchema). */
export const QUAL_TYPES = ['guidance_up', 'guidance_down', 'tone_shift', 'capex_cycle', 'new_segment', 'auditor_flag', 'rpt_flag', 'mgmt_change', 'demand_inflection'] as const;
const MAX_QUOTE_WORDS = 40;

export const CoreSignalsSchema = z.array(
  z.object({
    type: z.enum(QUAL_TYPES),
    direction: z.enum(['positive', 'negative', 'neutral']),
    severity: z.number().int().min(1).max(5),
    summary: z.string().min(1),
    evidence_page: z.number().int().min(1),
    evidence_quote: z
      .string()
      .min(1)
      .refine((q) => q.trim().split(/\s+/).length <= MAX_QUOTE_WORDS, `evidence_quote must be at most ${MAX_QUOTE_WORDS} words`),
  }),
);
export type QualSignal = z.infer<typeof CoreSignalsSchema>[number];

/** B-12: a quote that is not character-exact must still be this similar to one passage of the page (1 − edits / length). */
export const MIN_MATCH_RATIO = 0.9;
/** Words this long may differ by one edit (favorably / favourably); shorter words, every number and every negation must be exact. */
const FUZZY_WORD_LEN = 6;
/** D38: a quote this short says too little to be evidence unless it carries a number. */
const MIN_QUOTE_WORDS = 6;
/** D101 R1: a qual quote needs this many words of ≥ 3 letters, at most this share of digits and number punctuation, and fewer trailing figures. */
const MIN_PROSE_WORDS = 4;
const MAX_NUMBER_SHARE = 0.4;
const MAX_TRAILING_FIGURES = 2;
const FIGURE = /^[-+(]*₹?\d[\d,.]*%?\)*$/u;

/** D101 R1: a table row (a label followed by figures) or bare numbers, not a sentence or a bullet in words. */
export function numbersOnlyQuote(quote: string): boolean {
  const tokens = quote.replace(BR, ' ').trim().split(/\s+/);
  const proseWords = tokens.filter((t) => /^\p{L}{3,}$/u.test(t.replace(/^\P{L}+|\P{L}+$/gu, ''))).length;
  const chars = tokens.join('');
  const numberShare = (chars.match(/[\d.,%()+\-/₹]/gu) ?? []).length / Math.max(chars.length, 1);
  let trailing = 0;
  while (trailing < tokens.length && FIGURE.test(tokens[tokens.length - 1 - trailing]!)) trailing++;
  return proseWords < MIN_PROSE_WORDS || numberShare > MAX_NUMBER_SHARE || trailing > MAX_TRAILING_FIGURES;
}

const APPOINT = /\bappoint/i;
const TOP_TITLE = /\b(managing director|md|chief executive|ceo|chief financial|cfo|whole[- ]?time director|chair(man|person|woman)?)\b/i;
const REVIEWED = /\breview(ed)?\b/i;
const MODIFIED_OPINION = /emphasis of matter|\bqualified\b|\badverse\b|\bdisclaimer\b/i;
const ROUTINE_FILING = /accounting polic(y|ies)|re-?categori[sz]/i;
const RELATED_PARTY = /related[-\s]part|group compan|promoter entit/i;
const RPT = /\bRPTs?\b/;
const SUBSIDIARY = /subsidiar/i;
const SUBSIDIARY_DEAL = /transaction|\bloan|guarantee/i;
const PROMOTER_OR_HOLDING = /\bpromoter|holding\s+compan/i;
const PROMOTER_DEAL = /\ballot|transaction|\bloan|guarantee/i;
/** stock.sector values (CSV industry) of banks, NBFCs, HFCs, insurers, AMCs, brokers, fintechs and financial holding / investment companies. */
const BFSI_SECTOR = /\bbank|non banking|\bNBFC\b|housing finance|financial institution|insurance|asset management|stockbroking|fintech|financial technology|holding company|investment company/i;
const LENDING_OR_RAISE = /pipeline|sanction|disburs|\bfunded|\bloan|\bcredit|raised\s+capital|preferential|\bQIP\b|rights\s+issue|equity\s+shares|equity\s+securities|\btranches\b|capital\s+buffer|capital\s+adequacy|project\s+finance|private\s+capex|corporate\s+capex/i;
const BRANCHES = /\bbranch(es)?\b/i;

/** D118 rule codes; each retired signal's reason starts with its code. `skip` (eval only) turns rules off to measure them. */
export const TEXT_RULES = ['R-Q', 'R-A', 'R-N'] as const;
export type TextRule = (typeof TEXT_RULES)[number];
const QUESTION = /\?["'”’)\s]*$/u;
const UNMODIFIED = /\b(not\s+modified|unmodified)\b/i;
const MODIFIED_KEEP = /\bqualified\b|\badverse\b|\bdisclaimer\b|material\s+uncertaint/i;
const MERGER = /\bamalgamat|\bmerger\b|scheme\s+of\s+arrangement/i;

/**
 * D118 (S45, the 2 Nov digest): a label the quote does not carry. R-Q a question (any type); R-A an auditor_flag that only
 * says the opinion / conclusion is not modified; R-N new_segment on a merger / amalgamation / scheme of arrangement with a
 * subsidiary. (R-G, guidance_up only with raise wording, and R-T, tone_shift only with change wording, were dropped: on the
 * 34 labelled filings they retired 6/6 and 13/22 labelled-true predictions.)
 */
function labelReason(type: QualSignal['type'], quote: string, skip?: ReadonlySet<string>): string | null {
  const on = (r: TextRule) => !skip?.has(r);
  const text = quote.replace(BR, ' ').trim();
  if (on('R-Q') && QUESTION.test(text)) return 'R-Q: quote is a question';
  if (on('R-A') && type === 'auditor_flag' && UNMODIFIED.test(text) && !MODIFIED_KEEP.test(text)) return 'R-A: auditor_flag on an unmodified opinion';
  if (on('R-N') && type === 'new_segment' && MERGER.test(text) && SUBSIDIARY.test(text)) return 'R-N: new_segment is a subsidiary merger';
  return null;
}

/**
 * D121 (S47, Milind 2 Nov "rename and cap at severity 2"): a guidance_up quote with no raise wording, or a tone_shift quote
 * with no change / comparison wording, stays (the type is unchanged, so eval labels are too) but shows a soft label and
 * scores at most SOFT_SEVERITY_CAP, so it cannot lift a card over the bar alone. The R-G / R-T wording of D118, as a cap, not a retire.
 */
export const SOFT_SEVERITY_CAP = 2;
const RAISE = /\brais(e|es|ed|ing)\b|\bupgrad|\brevis(e|es|ed|ing)\s+(it\s+|them\s+)?up(ward)?s?\b|\bupward(ly)?\s+revis|\brevis(e|es|ed|ing)\s+(\w+\s+){0,3}upward|\bhigher\s+than\s+(\w+\s+)?(earlier|guided|previous)|\bincreas(e|es|ed|ing)\s+(\w+\s+)?guidance|\bguidance\s+(is\s+|has\s+been\s+)?(raised|increased|upgraded)|\bfrom\b[^.;]{1,40}\bto\s+a\s+higher\b/i;
const CHANGE = /\bthan\s+(the\s+)?(last|previous|earlier)\b|\bcompared\s+(to|with)\b|\bnow\s+(more|less)\b|\bturned\b|\bno\s+longer\b|\bfor\s+the\s+first\s+time\b|\bmore\s+(cautious|confident)\b|\bimproved\b|\bdeteriorated\b/i;
export const SOFT_LABEL = { guidance_up: 'Outlook', tone_shift: 'Mgmt comment' } as const;
export type SoftLabel = (typeof SOFT_LABEL)[keyof typeof SOFT_LABEL];

export function softLabel(type: string, quote: string): { label: SoftLabel; reason: string } | null {
  const text = quote.replace(BR, ' ').trim();
  if (type === 'guidance_up' && !RAISE.test(text)) return { label: SOFT_LABEL.guidance_up, reason: 'S-G: guidance_up quote has no raise wording' };
  if (type === 'tone_shift' && !CHANGE.test(text)) return { label: SOFT_LABEL.tone_shift, reason: 'S-T: tone_shift quote has no change / comparison wording' };
  return null;
}

/** D121: the severity a signal is stored and scored at, and the soft label it shows (null = full label). */
export function softCap(s: { type: string; severity: number; evidence_quote: string }): { severity: number; soft: { label: SoftLabel; reason: string; modelSeverity: number } | null } {
  const soft = softLabel(s.type, s.evidence_quote);
  return soft ? { severity: Math.min(s.severity, SOFT_SEVERITY_CAP), soft: { ...soft, modelSeverity: s.severity } } : { severity: s.severity, soft: null };
}

/**
 * D102 R3, after the model answers and before quote checks: routine disclosures are not signals. An appointment below
 * MD / CEO / CFO / whole-time director / chairman, an auditor having "reviewed" an item with no modified opinion or
 * emphasis of matter, an accounting-policy change or a re-categorisation application. (R2, re-typing forward-looking
 * tone_shift / demand_inflection to guidance, lowered eval precision and recall and was dropped.)
 * S43: an rpt_flag whose quote names no related party; a BFSI stock's capex_cycle whose quote is lending or a capital raise.
 * S44: a promoter or holding company with a deal word is a related party; a capex_cycle quote that mentions branches is build-out.
 */
export function routineReason(s: Pick<QualSignal, 'type' | 'evidence_quote'>, sector?: string | null, opts: { skip?: ReadonlySet<string> } = {}): string | null {
  const quote = s.evidence_quote;
  if (s.type === 'mgmt_change' && APPOINT.test(quote) && !TOP_TITLE.test(quote)) return 'routine: appointment below MD / CEO / CFO / WTD / chairman';
  if (s.type === 'auditor_flag' && REVIEWED.test(quote) && !MODIFIED_OPINION.test(quote)) return 'routine: auditor review, no modified opinion';
  if (ROUTINE_FILING.test(quote)) return 'routine: accounting policy / re-categorisation';
  if (s.type === 'rpt_flag' && !RELATED_PARTY.test(quote) && !RPT.test(quote) && !(SUBSIDIARY.test(quote) && SUBSIDIARY_DEAL.test(quote)) && !(PROMOTER_OR_HOLDING.test(quote) && PROMOTER_DEAL.test(quote))) return 'routine: rpt_flag quote names no related party';
  if (s.type === 'capex_cycle' && sector && BFSI_SECTOR.test(sector) && LENDING_OR_RAISE.test(quote) && !BRANCHES.test(quote)) return 'routine: capex_cycle quote is lending or a capital raise (BFSI)';
  return labelReason(s.type, quote, opts.skip); // D118, after the older rules so its counts are its own
}

const normaliseChar = (c: string) =>
  /\s/.test(c)
    ? ''
    : c
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[‘’`´]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/[‐‑‒–—―−]/g, '-');

/** D44: the signal dedupe key's form of a quote; frozen at the B-12 rules so a matcher change never re-keys stored rows. */
export const normaliseForKey = (s: string) => Array.from(s, normaliseChar).join('');

/**
 * D100: spans that read the same however the PDF or the model wrote them, matched at a position of the original text:
 * a <br> tag (the model appends `</br>`), a hyphen at a line break (busi-\nness = business), ₹ / Rs. / INR before a number.
 */
const BR = /<\/?br\s*\/?>/giu;
/** A hyphen then a line break in the PDF, which the model often copies as "tech- led": joined on both sides. */
const HYPHEN_BREAK = /(?<=\p{L})[-‐‑]\s+(?=\p{L})/gu;
/**
 * S36: for matching, any hyphen inside a word reads as nothing, with or without a line break after it, so a real hyphen
 * the PDF breaks the line at ("year-\non-year") reads the same as the quote's "year-on-year" (D100 joined the page only).
 */
const HYPHEN_IN_WORD = /(?<=\p{L})[-‐‑‒–—―−]\s*(?=\p{L}|$)/uy;
const SPANS: [RegExp, string][] = [
  [new RegExp(BR.source, 'iuy'), ''],
  [HYPHEN_IN_WORD, ''],
  [/(?:₹|(?<![\p{L}\p{N}])(?:rs\.?|inr)(?=\s*\d))/iuy, '₹'],
];

/** The normalised text plus, for each of its characters, the index of the original character it came from. */
function normaliseWithMap(s: string): { text: string; from: number[] } {
  let text = '';
  const from: number[] = [];
  let i = 0;
  outer: while (i < s.length) {
    for (const [re, to] of SPANS) {
      re.lastIndex = i;
      const m = re.exec(s);
      if (!m) continue;
      text += to;
      for (let k = 0; k < to.length; k++) from.push(i);
      i += m[0].length || 1;
      continue outer;
    }
    const c = String.fromCodePoint(s.codePointAt(i)!);
    const n = normaliseChar(c);
    text += n;
    for (let k = 0; k < n.length; k++) from.push(i);
    i += c.length;
  }
  return { text, from };
}

/** Compare text as it reads, not as the PDF lays it out: case, Unicode forms, quote/dash/₹ variants, <br>, hyphens inside words and whitespace are ignored. */
export const normaliseForMatch = (s: string) => normaliseWithMap(s).text;

const NEGATIONS = new Set(['not', 'no', 'nor', 'never', 'neither', 'none', 'nil', 'without', 'cannot']);
/** Words as read, hyphenated ones joined (re-estimation = reestimation). */
const spansRead = (s: string) => SPANS.reduce((t, [re, to]) => t.replace(new RegExp(re.source, re.flags.replace('y', 'g')), to === '₹' ? ' ' : to), s);
const words = (s: string) => spansRead(s).normalize('NFKC').toLowerCase().replace(/(\p{L})[-‐‑‒–—―−](\p{L})/gu, '$1$2').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const numbers = (s: string) => normaliseForMatch(s).match(/\d+/g) ?? [];

/** Fewest edits that turn `quote` into some passage of `text`, and where that passage starts and ends (Sellers 1980). */
function bestPassage(quote: string, text: string): { edits: number; start: number; end: number } {
  const m = quote.length;
  let cost = Int32Array.from({ length: m + 1 }, (_, i) => i);
  let from = new Int32Array(m + 1);
  let best = { edits: m, start: 0, end: 0 };
  for (let j = 1; j <= text.length; j++) {
    const c2 = new Int32Array(m + 1);
    const f2 = new Int32Array(m + 1);
    f2[0] = j;
    for (let i = 1; i <= m; i++) {
      const sub = cost[i - 1]! + (quote[i - 1] === text[j - 1] ? 0 : 1);
      const skipQuote = c2[i - 1]! + 1;
      const skipText = cost[i]! + 1;
      if (sub <= skipQuote && sub <= skipText) [c2[i], f2[i]] = [sub, from[i - 1]!];
      else if (skipQuote <= skipText) [c2[i], f2[i]] = [skipQuote, f2[i - 1]!];
      else [c2[i], f2[i]] = [skipText, from[i]!];
    }
    if (c2[m]! < best.edits) best = { edits: c2[m]!, start: f2[m]!, end: j };
    cost = c2;
    from = f2;
  }
  return best;
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) [i, j] = [i + 1, j + 1];
    else {
      if (++edits > 1) return false;
      if (a.length > b.length) i++;
      else if (b.length > a.length) j++;
      else [i, j] = [i + 1, j + 1];
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Why a near passage still is not the quote: a number, a negation or a short word differs, or a long word by more than one edit. */
function wordProblem(quote: string, passage: string): string | null {
  if (numbers(quote).join(',') !== numbers(passage).join(',')) return `numbers differ (${numbers(quote).join(' ')} vs ${numbers(passage).join(' ')})`;
  const negs = (t: string) => words(t).filter((w) => NEGATIONS.has(w)).join(' ');
  if (negs(quote) !== negs(passage)) return `negation differs ("${negs(quote)}" vs "${negs(passage)}")`;
  const tokens = new Set(words(passage));
  for (const w of words(quote)) {
    if (tokens.has(w)) continue;
    if (w.length >= FUZZY_WORD_LEN && !/\d/.test(w) && [...tokens].some((t) => withinOneEdit(w, t))) continue;
    return `word "${w}" not in the passage`;
  }
  return null;
}

export interface EvidenceMatch {
  page: number; // where the quote was found; differs from the cited page by at most 1
  ratio: number; // 1 = exact after normalisation
}
/** `model_quote`: the model's own words, kept on a fuzzy or ±1-page match for audit (D38); the digest shows only evidence_quote. */
export type VerifiedSignal = Verified<QualSignal>;
/** Anything that cites a page and a quote: a qual signal, or a client checklist answer (B-27). */
export type Evidence = { evidence_page: number; evidence_quote: string };
export type Verified<S extends Evidence> = S & { match: EvidenceMatch; model_quote?: string };

/**
 * spec §5 / I3 (B-12): a qual signal stays only if its quote is in the extracted text of its cited page or the page
 * before or after it, exactly after normalisation or at ≥ MIN_MATCH_RATIO with every number, negation and short word
 * exact. A kept signal carries the page it was found on and, for a fuzzy match, the page's own text as its quote
 * (the model's quote moves to model_quote, as on a ±1-page match). Quotes under 6 words without a number are dropped (D38);
 * with `prose` (qual signals, not checklist answers), so is a table row or bare numbers (D101 R1).
 * The rest are dropped with a reason, for the count in the digest footer.
 */
export function verifyQuotes<S extends Evidence = QualSignal>(signals: S[], textByPage: string[], opts: { prose?: boolean } = {}): { kept: Verified<S>[]; dropped: { signal: S; reason: string }[] } {
  const kept: Verified<S>[] = [];
  const dropped: { signal: S; reason: string }[] = [];
  for (const signal of signals) {
    const cited = signal.evidence_page;
    const untagged = signal.evidence_quote.replace(BR, ' ').trim(); // D100: the stored quote never carries the model's </br>
    const raw = untagged.replace(/^(\.\.\.|…)|(\.\.\.|…)$/g, '').trim();
    const quote = normaliseForMatch(raw);
    const pages = [cited, cited - 1, cited + 1].filter((p) => p >= 1 && p <= textByPage.length);
    if (!pages.length) {
      dropped.push({ signal, reason: `page ${cited} not in document (${textByPage.length} pages)` });
      continue;
    }
    if (!quote) {
      dropped.push({ signal, reason: 'empty quote' });
      continue;
    }
    const nWords = raw.split(/\s+/).length;
    if (nWords < MIN_QUOTE_WORDS && !/\d/.test(raw)) {
      dropped.push({ signal, reason: `quote has ${nWords} words (< ${MIN_QUOTE_WORDS}) and no number` });
      continue;
    }
    if (opts.prose && numbersOnlyQuote(raw)) {
      dropped.push({ signal, reason: 'table row / numbers' });
      continue;
    }
    const exact = pages.find((p) => normaliseForMatch(textByPage[p - 1]!).includes(quote));
    if (exact !== undefined) {
      const moved = exact !== cited || untagged !== signal.evidence_quote.trim();
      kept.push({ ...signal, evidence_page: exact, evidence_quote: untagged, match: { page: exact, ratio: 1 }, ...(moved && { model_quote: signal.evidence_quote }) });
      continue;
    }
    let best: { page: number; ratio: number; passage: string; problem: string | null } | null = null;
    for (const p of pages) {
      const page = textByPage[p - 1]!;
      const { text, from } = normaliseWithMap(page);
      const b = bestPassage(quote, text);
      const ratio = 1 - b.edits / quote.length;
      if (best && ratio <= best.ratio) continue;
      const passage = b.end > b.start ? page.slice(from[b.start], from[b.end - 1]! + 1).replace(HYPHEN_BREAK, '').replace(/\s+/g, ' ').trim() : '';
      best = { page: p, ratio, passage, problem: wordProblem(raw, passage) };
    }
    if (best && best.ratio >= MIN_MATCH_RATIO && !best.problem) {
      kept.push({ ...signal, evidence_page: best.page, evidence_quote: best.passage, match: { page: best.page, ratio: best.ratio }, model_quote: signal.evidence_quote });
    } else {
      const why = !best || best.ratio < MIN_MATCH_RATIO ? `best ratio ${(best?.ratio ?? 0).toFixed(2)} < ${MIN_MATCH_RATIO}` : best.problem;
      dropped.push({ signal, reason: `quote not found on page ${pages.join('/')}: ${why}` });
    }
  }
  return { kept, dropped };
}
