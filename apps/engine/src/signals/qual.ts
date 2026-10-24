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

/** Compare text as it reads, not as the PDF lays it out: case, Unicode forms, quote/dash variants and whitespace are ignored. */
export const normaliseForMatch = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(/\s+/g, '');

/** spec §5: a qual signal stays only if its quote is in the extracted text of its page; the rest are dropped and counted. */
export function verifyQuotes(signals: QualSignal[], textByPage: string[]): { kept: QualSignal[]; dropped: { signal: QualSignal; reason: string }[] } {
  const kept: QualSignal[] = [];
  const dropped: { signal: QualSignal; reason: string }[] = [];
  for (const signal of signals) {
    const page = textByPage[signal.evidence_page - 1];
    const quote = normaliseForMatch(signal.evidence_quote.trim().replace(/^(\.\.\.|…)|(\.\.\.|…)$/g, ''));
    if (page === undefined) dropped.push({ signal, reason: `page ${signal.evidence_page} not in document (${textByPage.length} pages)` });
    else if (!quote || !normaliseForMatch(page).includes(quote)) dropped.push({ signal, reason: `quote not found on page ${signal.evidence_page}` });
    else kept.push(signal);
  }
  return { kept, dropped };
}
