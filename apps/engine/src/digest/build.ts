import { rankForCards } from '../signals/score.ts';
import { DigestJSON, DISCLAIMER, type DigestFooter } from './digest-json.ts';

const SIGNALS_PER_CARD = 5;

export interface SignalRow {
  id?: number; // the signal row (absent in offline fixtures); scenario lines cite it (B-15)
  stock: { symbol: string; name: string };
  ruleId: string;
  kind: 'quant' | 'qual';
  severity: number;
  text: string;
  link: string;
  page: number | null;
  quote: string | null; // filing text (D37/D38)
  detectedAt: Date;
  filedAt?: Date | null; // D104: the document's exchange filing time; recency is weighed from it
  filings?: number; // D91: the filings this fact was merged from, when more than one
  soft?: 'Outlook' | 'Mgmt comment'; // D121: payload.soft_label
  pagesAnalysed?: { sent: number; of: number }; // D122 (5): the prompt read only pages 1-sent of this document
}

/**
 * spec §5–§6: score each stock; a stock gets a card if its score ≥ cardThreshold or it has a severity-5 signal; cards by
 * score desc, at most maxCards, the rest as one-line overflow rows. Signals outside the 7-day window do not count.
 */
export function buildDigest(o: { forDate: string; now: Date; signals: SignalRow[]; footer: DigestFooter; maxCards: number; cardThreshold: number }): DigestJSON {
  const ranked = rankForCards(o.signals, o.now, o.cardThreshold);
  const digest: DigestJSON = {
    version: 1,
    forDate: o.forDate,
    cards: ranked.slice(0, o.maxCards).map(({ sigs, score }) => ({
      stock: sigs[0]!.stock,
      score,
      signals: sigs.slice(0, SIGNALS_PER_CARD).map((s) => ({
        ...(s.id === undefined ? {} : { id: s.id }),
        ruleId: s.ruleId, kind: s.kind, severity: s.severity, text: s.text, link: s.link, page: s.page, quote: s.quote, detectedAt: s.detectedAt.toISOString(),
        ...(s.filedAt ? { filedAt: s.filedAt.toISOString() } : {}),
        ...(s.filings && s.filings > 1 ? { filings: s.filings } : {}),
        ...(s.soft ? { soft: s.soft } : {}),
        ...(s.pagesAnalysed ? { pagesAnalysed: s.pagesAnalysed } : {}),
      })),
      why: null,
      scenarios: null,
      whatToCheck: [],
    })),
    overflow: ranked.slice(o.maxCards).map(({ sigs, score }) => ({ stock: sigs[0]!.stock, score, top: `${sigs[0]!.ruleId}: ${sigs[0]!.text}`, ...(sigs[0]!.soft ? { soft: sigs[0]!.soft } : {}) })),
    footer: o.footer,
    disclaimer: DISCLAIMER,
  };
  return DigestJSON.parse(digest);
}
