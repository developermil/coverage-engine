import { z } from 'zod';

/** D9: on every card and in the footer. */
export const DISCLAIMER = 'Automated summary of exchange filings. Not investment advice.';

const Stock = z.strictObject({ symbol: z.string(), name: z.string() });

/** D38: `quote` is filing text only; the model's own words never reach the digest. */
const Signal = z.strictObject({
  ruleId: z.string(),
  kind: z.enum(['quant', 'qual']),
  severity: z.number().int().min(1).max(5),
  text: z.string(),
  link: z.string(), // the filing PDF
  page: z.number().int().positive().nullable(),
  quote: z.string().nullable(),
  detectedAt: z.string(), // ISO
});

/** D9: qualitative bull/base/bear, drivers + multiple band, no point targets. Written by scenario_writer (B-15). */
const Scenario = z.strictObject({ drivers: z.string(), multipleBand: z.string() });

const Card = z.strictObject({
  stock: Stock,
  score: z.number(),
  signals: z.array(Signal).max(5),
  why: z.array(z.string()).max(3).nullable(), // null until B-15
  scenarios: z.strictObject({ bull: Scenario, base: Scenario, bear: Scenario }).nullable(), // null until B-15
  whatToCheck: z.array(z.string()).max(3),
});

const Doc = z.strictObject({ label: z.string(), url: z.string() });

/** R12: always present. */
export const DigestFooter = z.strictObject({
  discovered: z.number().int().nonnegative(), // documents discovered in the last 24 h
  analysed: z.number().int().nonnegative(), // documents with a new analysis in the last 24 h
  failed: z.array(Doc.extend({ error: z.string() })), // every document with status failed
  needsOcr: z.array(Doc), // every document with needs_ocr = true (scanned, not analysed in MVP)
  sourcesUnreachable: z.array(z.string()), // failed stage runs in the last 24 h, `<stage>: <error>`
  spendInr: z.number().nonnegative(),
  capInr: z.number().positive(),
  staleDays: z.number().int().positive(),
  staleStocks: z.array(z.strictObject({ symbol: z.string(), lastPeriodEnd: z.string().nullable() })),
  backlog: z.number().int().nonnegative(), // F4: text-layer documents still waiting for analysis
  skippedPrompts: z.array(z.string()), // D38: `<file>: <problem>`
  droppedSignals: z.number().int().nonnegative().optional(), // qual signals whose quote was not on their page (when known)
  linkOnly: z.array(Doc.extend({ reason: z.string() })).optional(), // B-11b (D23): transcript link letters whose transcript is not stored
});
export type DigestFooter = z.infer<typeof DigestFooter>;

/** D16 / spec §8: the one canonical digest every renderer reads. */
export const DigestJSON = z.strictObject({
  version: z.literal(1),
  forDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cards: z.array(Card),
  overflow: z.array(z.strictObject({ stock: Stock, score: z.number(), top: z.string() })),
  footer: DigestFooter,
  disclaimer: z.literal(DISCLAIMER),
});
export type DigestJSON = z.infer<typeof DigestJSON>;
export type DigestCard = DigestJSON['cards'][number];
