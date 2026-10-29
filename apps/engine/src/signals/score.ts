const DAY = 86_400_000;
/** spec §5: signals older than this do not count. */
export const SCORE_WINDOW_DAYS = 7;
/** D102: a stock's score counts its strongest signal of at most this many signal types. */
export const SCORE_TOP_TYPES = 3;

/** spec §5: 1.0 today → 0.5 at 7 days, linear; 0 outside the window (and for a signal from the future). */
export const recencyWeight = (ageDays: number) => (ageDays < 0 || ageDays > SCORE_WINDOW_DAYS ? 0 : 1 - ageDays / (2 * SCORE_WINDOW_DAYS));

/** `filedAt`: the exchange filing time of the signal's document (D104); null or absent → `detectedAt`. */
type Scored = { ruleId: string; severity: number; detectedAt: Date; filedAt?: Date | null };
/** D104: a signal is as old as its filing, so a July deck detected by yesterday's backfill is outside the window. */
export const signalTime = (s: Scored) => s.filedAt ?? s.detectedAt;
const ageDays = (s: Scored, now: Date) => (now.getTime() - signalTime(s).getTime()) / DAY;
const weighted = (s: Scored, now: Date) => s.severity * recencyWeight(ageDays(s, now));

/**
 * D102 card order: the strongest signal of each type first, then the rest; each part by severity × recency weight desc,
 * then severity desc, then newest. Signals outside the window are left out.
 */
export function cardOrder<T extends Scored>(signals: T[], now: Date): T[] {
  const sorted = signals.filter((s) => recencyWeight(ageDays(s, now)) > 0)
    .sort((a, b) => weighted(b, now) - weighted(a, now) || b.severity - a.severity || ageDays(a, now) - ageDays(b, now));
  const seen = new Set<string>();
  const first: T[] = [];
  const rest: T[] = [];
  for (const s of sorted) (seen.has(s.ruleId) ? rest : (seen.add(s.ruleId), first)).push(s);
  return [...first, ...rest];
}

/** spec §5 as amended by D102: stock score = Σ severity × recency weight of the top 3 signals, at most one per signal type. */
export const stockScore = (signals: Scored[], now: Date) => {
  const seen = new Set<string>();
  return cardOrder(signals, now).filter((s) => !seen.has(s.ruleId) && seen.add(s.ruleId)).slice(0, SCORE_TOP_TYPES).reduce((sum, s) => sum + weighted(s, now), 0);
};

/** spec §5: a card when score ≥ card_threshold or any severity-5 signal inside the window. */
export const getsCard = (signals: Scored[], now: Date, cardThreshold: number) =>
  round(stockScore(signals, now)) >= cardThreshold || signals.some((s) => s.severity === 5 && recencyWeight(ageDays(s, now)) > 0);

/** D102 tie-break: the stock's total evidence, Σ severity × recency weight over all its signals inside the window (the pre-D102 score). */
export const totalEvidence = (signals: Scored[], now: Date) => signals.reduce((sum, s) => sum + weighted(s, now), 0);

/**
 * The one ranking the digest uses (B-15): signals inside the window grouped by stock, stocks that get a card by score desc,
 * ties by total evidence desc, then newest signal, then symbol (D102); each stock's signals in card order. Scores rounded to 2 decimals.
 */
export function rankForCards<T extends Scored & { stock: { symbol: string } }>(signals: T[], now: Date, cardThreshold: number): { sigs: T[]; score: number }[] {
  const byStock = new Map<string, T[]>();
  for (const s of signals) if (recencyWeight(ageDays(s, now)) > 0) byStock.set(s.stock.symbol, [...(byStock.get(s.stock.symbol) ?? []), s]);
  return [...byStock.values()]
    .filter((sigs) => getsCard(sigs, now, cardThreshold))
    .map((sigs) => ({ sigs: cardOrder(sigs, now), score: round(stockScore(sigs, now)), evidence: round(totalEvidence(sigs, now)), newest: Math.max(...sigs.map((s) => signalTime(s).getTime())) }))
    .sort((a, b) => b.score - a.score || b.evidence - a.evidence || b.newest - a.newest || a.sigs[0]!.stock.symbol.localeCompare(b.sigs[0]!.stock.symbol))
    .map(({ sigs, score }) => ({ sigs, score }));
}

const round = (n: number) => Math.round(n * 100) / 100;
