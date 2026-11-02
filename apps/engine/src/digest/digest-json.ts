import { z } from 'zod';

/** D9: on every card and in the footer. */
export const DISCLAIMER = 'Automated summary of exchange filings. Not investment advice.';

const Stock = z.strictObject({ symbol: z.string(), name: z.string() });

/** D38: `quote` is filing text only; the model's own words never reach the digest. */
const Signal = z.strictObject({
  id: z.number().int().optional(), // the signal row; scenario lines cite it (B-15)
  ruleId: z.string(),
  kind: z.enum(['quant', 'qual']),
  severity: z.number().int().min(1).max(5),
  text: z.string(),
  link: z.string(), // the filing PDF
  page: z.number().int().positive().nullable(),
  quote: z.string().nullable(),
  detectedAt: z.string(), // ISO
  filedAt: z.string().optional(), // ISO, the document's exchange filing time (D104)
  filings: z.number().int().min(2).optional(), // D91: the same fact merged from this many filings
  soft: z.enum(['Outlook', 'Mgmt comment']).optional(), // D121: shown instead of the type's label; severity already capped at 2
  pagesAnalysed: z.strictObject({ sent: z.number().int().positive(), of: z.number().int().positive() }).optional(), // D122 (5): the prompt read pages 1-sent of a longer document
});

/**
 * D9 / B-15: qualitative bull/base/bear from scenario_writer, 1–3 lines each, every line citing the signal ids it rests
 * on; no point target, target multiple or rupee figure (checked in code, digest/scenario.ts).
 */
const Scenario = z.array(z.strictObject({ text: z.string(), signalIds: z.array(z.number().int()).min(1) })).min(1).max(3);

/** XBRL figures beside an answer (D5: stored values, never the model's numbers). */
const Figure = z.strictObject({ metric: z.string(), latest: z.string(), yearAgo: z.string(), periodEnd: z.string().nullable(), yearAgoEnd: z.string().nullable() });
export type Figure = z.infer<typeof Figure>;

/** B-27 (spec §8): one client prompt's output on one filing, on its tenant's card only. Quotes are filing text (D37/D38). */
export const ClientCardSection = z.strictObject({
  promptId: z.string(),
  version: z.number().int(),
  docLabel: z.string(),
  link: z.string(),
  answers: z.array(z.strictObject({
    questionId: z.string(),
    question: z.string(),
    status: z.enum(['answered', 'not_addressed', 'quote_failed']),
    answer: z.string().nullable(),
    page: z.number().int().positive().nullable(),
    quote: z.string().nullable(),
    reason: z.string().optional(),
  })),
  facts: z.array(z.strictObject({ label: z.string(), value: z.string(), page: z.number().int().positive(), quote: z.string() })), // D52: display only
  pagesSent: z.number().int().nonnegative().optional(), // D66: pages the prompt read ("Stage 3 not found in N pages")
  pagesAnalysed: z.strictObject({ sent: z.number().int().positive(), of: z.number().int().positive() }).optional(), // D122 (5): the client prompt read pages 1-sent of a longer document
  flags: z.array(z.strictObject({ flag: z.string(), page: z.number().int().positive(), quote: z.string() })),
  counts: z.strictObject({ answered: z.number().int(), notAddressed: z.number().int(), quoteFailed: z.number().int() }),
  droppedFacts: z.number().int().nonnegative(),
  figures: z.array(Figure.extend({ questionId: z.string() })),
});
export type ClientCardSection = z.infer<typeof ClientCardSection>;

const Card = z.strictObject({
  stock: Stock,
  score: z.number(),
  signals: z.array(Signal).max(5),
  why: z.array(z.string()).max(3).nullable(), // not written yet (null)
  scenarios: z.strictObject({ bull: Scenario, base: Scenario, bear: Scenario }).nullable(), // null: not generated (no LLM, budget, or invalid output)
  whatToCheck: z.array(z.string()).max(3),
  client: z.array(ClientCardSection).optional(), // B-27: the tenant's client layer; absent for tenants without one
  // D119: new = a scoring signal filed since the tenant's previous sent digest, or the score rose; repeat = collapsed to one
  // line. Absent = not classified (every card full, no tag). firstShown: the date this card's current run began (null: unknown).
  seen: z.enum(['new', 'repeat']).optional(),
  firstShown: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

const Doc = z.strictObject({ label: z.string(), url: z.string() });

/** R12: always present. */
export const DigestFooter = z.strictObject({
  discovered: z.number().int().nonnegative(), // documents discovered in the last 24 h
  discoveredBySymbol: z.record(z.string(), z.number().int().nonnegative()).optional(), // D122 (2): the same by stock; a tenant footer sums its own and drops this
  analysed: z.number().int().nonnegative(), // documents with a new analysis in the last 24 h
  failed: z.array(Doc.extend({ error: z.string() })), // every document with status failed
  needsOcr: z.array(Doc), // every document with needs_ocr = true (scanned, not analysed in MVP)
  sourcesUnreachable: z.array(z.string()), // failed stage runs in the last 24 h, `<stage>: <error>`
  spendInr: z.number().nonnegative(), // the IST day's llm_spend_daily, incl GST (D122 (4): read after scenario_writer ran)
  scenarioInr: z.number().nonnegative().optional(), // D122 (4): the scenario_writer part of spendInr
  fx: z.strictObject({ usdInr: z.number().positive(), gst: z.number().min(0).max(1) }).optional(), // D122 (4): the basis the ₹ are shown at
  capInr: z.number().positive(),
  staleDays: z.number().int().positive(),
  staleStocks: z.array(z.strictObject({ symbol: z.string(), lastPeriodEnd: z.string().nullable() })),
  backlog: z.number().int().nonnegative(), // F4: text-layer documents still waiting for analysis
  skippedPrompts: z.array(z.string()), // D38: `<file>: <problem>`
  droppedSignals: z.number().int().nonnegative().optional(), // qual signals whose quote was not on their page (when known)
  linkOnly: z.array(Doc.extend({ reason: z.string() })).optional(), // B-11b (D23): transcript link letters whose transcript is not stored
  // D92: BSE requests on the digest's IST date vs the daily caps; paused = a 403 stopped BSE for the rest of that day
  bse: z.strictObject({ date: z.string(), api: z.number().int(), apiCap: z.number().int(), www: z.number().int(), wwwCap: z.number().int(), paused: z.boolean(), pausedSince: z.string().optional() }).optional(), // D113: pausedSince e.g. "2026-10-30 05:30 IST (403)"
});
export type DigestFooter = z.infer<typeof DigestFooter>;

/** D16 / spec §8: the one canonical digest every renderer reads. */
export const DigestJSON = z.strictObject({
  version: z.literal(1),
  forDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cards: z.array(Card),
  overflow: z.array(z.strictObject({ stock: Stock, score: z.number(), top: z.string(), soft: z.enum(['Outlook', 'Mgmt comment']).optional() })), // D121: the top signal's soft label
  // D67 (3): the owning tenant's checklist on stocks without a card (a card shows its own), in watchlist order
  checklistUpdates: z.array(z.strictObject({ symbol: z.string(), sections: z.array(ClientCardSection).min(1) })).optional(),
  footer: DigestFooter,
  disclaimer: z.literal(DISCLAIMER),
});
export type DigestJSON = z.infer<typeof DigestJSON>;
export type DigestCard = DigestJSON['cards'][number];
