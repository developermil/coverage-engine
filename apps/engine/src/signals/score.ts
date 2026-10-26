const DAY = 86_400_000;
/** spec §5: signals older than this do not count. */
export const SCORE_WINDOW_DAYS = 7;

/** spec §5: 1.0 today → 0.5 at 7 days, linear; 0 outside the window (and for a signal from the future). */
export const recencyWeight = (ageDays: number) => (ageDays < 0 || ageDays > SCORE_WINDOW_DAYS ? 0 : 1 - ageDays / (2 * SCORE_WINDOW_DAYS));

type Scored = { severity: number; detectedAt: Date };
const ageDays = (s: Scored, now: Date) => (now.getTime() - s.detectedAt.getTime()) / DAY;

/** spec §5 stock score = Σ severity × recency weight. */
export const stockScore = (signals: Scored[], now: Date) => signals.reduce((sum, s) => sum + s.severity * recencyWeight(ageDays(s, now)), 0);

/** spec §5: a card when score ≥ card_threshold or any severity-5 signal inside the window. */
export const getsCard = (signals: Scored[], now: Date, cardThreshold: number) =>
  round(stockScore(signals, now)) >= cardThreshold || signals.some((s) => s.severity === 5 && recencyWeight(ageDays(s, now)) > 0);

/**
 * The one ranking the digest uses (B-15): signals inside the window grouped by stock, stocks that get a card by score desc
 * (ties by symbol), each stock's signals by severity desc, then newest first. Scores rounded to 2 decimals.
 */
export function rankForCards<T extends Scored & { stock: { symbol: string } }>(signals: T[], now: Date, cardThreshold: number): { sigs: T[]; score: number }[] {
  const byStock = new Map<string, T[]>();
  for (const s of signals) if (recencyWeight(ageDays(s, now)) > 0) byStock.set(s.stock.symbol, [...(byStock.get(s.stock.symbol) ?? []), s]);
  return [...byStock.values()]
    .filter((sigs) => getsCard(sigs, now, cardThreshold))
    .map((sigs) => ({ sigs: [...sigs].sort((a, b) => b.severity - a.severity || ageDays(a, now) - ageDays(b, now)), score: round(stockScore(sigs, now)) }))
    .sort((a, b) => b.score - a.score || a.sigs[0]!.stock.symbol.localeCompare(b.sigs[0]!.stock.symbol));
}

const round = (n: number) => Math.round(n * 100) / 100;
