import { recencyWeight, stockScore } from '../signals/score.ts';
import { DigestJSON, DISCLAIMER, type DigestFooter } from './digest-json.ts';

const DAY = 86_400_000;
const SIGNALS_PER_CARD = 5;

export interface SignalRow {
  stock: { symbol: string; name: string };
  ruleId: string;
  kind: 'quant' | 'qual';
  severity: number;
  text: string;
  link: string;
  page: number | null;
  quote: string | null; // filing text (D37/D38)
  detectedAt: Date;
}

/**
 * spec §5–§6: score each stock; a stock gets a card if its score ≥ cardThreshold or it has a severity-5 signal; cards by
 * score desc, at most maxCards, the rest as one-line overflow rows. Signals outside the 7-day window do not count.
 */
export function buildDigest(o: { forDate: string; now: Date; signals: SignalRow[]; footer: DigestFooter; maxCards: number; cardThreshold: number }): DigestJSON {
  const age = (s: SignalRow) => (o.now.getTime() - s.detectedAt.getTime()) / DAY;
  const byStock = new Map<string, SignalRow[]>();
  for (const s of o.signals) if (recencyWeight(age(s)) > 0) byStock.set(s.stock.symbol, [...(byStock.get(s.stock.symbol) ?? []), s]);
  const ranked = [...byStock.values()]
    .map((sigs) => ({ sigs: [...sigs].sort((a, b) => b.severity - a.severity || age(a) - age(b)), score: round(stockScore(sigs, o.now)) }))
    .filter((x) => x.score >= o.cardThreshold || x.sigs.some((s) => s.severity === 5))
    .sort((a, b) => b.score - a.score || a.sigs[0]!.stock.symbol.localeCompare(b.sigs[0]!.stock.symbol));
  const digest: DigestJSON = {
    version: 1,
    forDate: o.forDate,
    cards: ranked.slice(0, o.maxCards).map(({ sigs, score }) => ({
      stock: sigs[0]!.stock,
      score,
      signals: sigs.slice(0, SIGNALS_PER_CARD).map((s) => ({
        ruleId: s.ruleId, kind: s.kind, severity: s.severity, text: s.text, link: s.link, page: s.page, quote: s.quote, detectedAt: s.detectedAt.toISOString(),
      })),
      why: null,
      scenarios: null,
      whatToCheck: [],
    })),
    overflow: ranked.slice(o.maxCards).map(({ sigs, score }) => ({ stock: sigs[0]!.stock, score, top: `${sigs[0]!.ruleId}: ${sigs[0]!.text}` })),
    footer: o.footer,
    disclaimer: DISCLAIMER,
  };
  return DigestJSON.parse(digest);
}

const round = (n: number) => Math.round(n * 100) / 100;
