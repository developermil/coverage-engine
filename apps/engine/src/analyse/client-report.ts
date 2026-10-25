import type { ClientCardSection, Figure } from '../digest/digest-json.ts';

// B-27: what `ce prompt test` reports and what a card shows beside an answer. Figures are stored XBRL values (D5).

const DAY = 86_400_000;
const AMOUNTS = new Set(['nii', 'pat_owners', 'interest_earned', 'interest_income', 'net_premium_earned', 'gross_premium']);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const yearBefore = (end: string) => `${Number(end.slice(0, 4)) - 1}${end.slice(4)}`;

/** INR amounts in ₹ crore; ratios (stored as fractions, D49/D63) in %. */
function show(metric: string, v: number): string {
  if (AMOUNTS.has(metric)) return `₹${(v / 1e7).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} cr`;
  return `${(v * 100).toFixed(2)} %`;
}

/**
 * The latest quarter with stored XBRL that ended before the filing, and the same quarter a year earlier, for each named
 * metric; 'not stored' where there is no row.
 */
export function checklistFigures(rows: { periodEnd: Date; metricName: string; value: number }[], names: string[], filedAt: Date): Figure[] {
  const ends = rows.filter((r) => r.periodEnd.getTime() < filedAt.getTime() + DAY).map((r) => ymd(r.periodEnd)).sort();
  const latest = ends.at(-1) ?? null;
  const ago = latest ? yearBefore(latest) : null;
  const value = (end: string | null, m: string) => {
    const r = end ? rows.find((x) => x.metricName === m && ymd(x.periodEnd) === end) : undefined;
    return r ? show(m, r.value) : 'not stored';
  };
  return names.map((metric) => ({ metric, latest: value(latest, metric), yearAgo: value(ago, metric), periodEnd: latest, yearAgoEnd: ago }));
}

/** How a display fact is shown (D52, D67 (1)); any other label as stored. */
const FACT_TEXT: Record<string, string> = { gross_stage3_pct: 'Gross Stage 3', net_stage3_pct: 'Net Stage 3', gnpa_pct_reported: 'GNPA (reported)', nnpa_pct_reported: 'NNPA (reported)' };
export const factText = (label: string) => FACT_TEXT[label] ?? label;

export const STATUS_TEXT = { answered: 'answered', not_addressed: 'not addressed', quote_failed: 'not addressed (quote failed)' } as const;
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/** .review/b27-answers.md: one table per filing, every question, an empty column for Milind's mark. */
export function renderAnswersMarkdown(sections: ClientCardSection[], header = ''): string {
  const out: string[] = [];
  if (header) out.push(header, '');
  const total = { answered: 0, notAddressed: 0, quoteFailed: 0 };
  for (const s of sections) for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += s.counts[k];
  out.push(`Total over ${sections.length} filing(s): answered ${total.answered} · not addressed ${total.notAddressed} · quote failed ${total.quoteFailed}`, '');
  for (const s of sections) {
    out.push(`## ${s.docLabel}`, '', `[filing](${s.link}) · prompt ${s.promptId}@${s.version} · answered ${s.counts.answered} · not addressed ${s.counts.notAddressed} · quote failed ${s.counts.quoteFailed}`, '');
    out.push('| # | Question | Answer | Page | Quote | XBRL figures | Milind: right / wrong / missing |', '|---|---|---|---|---|---|---|');
    s.answers.forEach((a, i) => {
      const figs = s.figures.filter((f) => f.questionId === a.questionId)
        .map((f) => `${f.metric}: ${f.latest} (${f.periodEnd ?? '-'}) vs ${f.yearAgo} (${f.yearAgoEnd ?? '-'})`).join('<br>');
      const answer = a.status === 'answered' ? a.answer! : `${STATUS_TEXT[a.status]}${a.reason ? ` — ${a.reason}` : ''}`;
      out.push(`| ${i + 1} | ${cell(a.question)} | ${cell(answer)} | ${a.page ?? ''} | ${a.quote ? `“${cell(a.quote)}”` : ''} | ${figs} |  |`);
    });
    if (s.facts.length || s.droppedFacts || s.pagesSent !== undefined) {
      const none = s.pagesSent === undefined ? 'none' : `none found in the ${s.pagesSent} pages sent (asked of NBFCs/HFCs only)`;
      out.push('', `Display-only facts (D52, never a quant input): ${s.facts.map((f) => `${factText(f.label)} ${f.value} (p. ${f.page}: “${cell(f.quote)}”)`).join('; ') || none}${s.droppedFacts ? ` · ${s.droppedFacts} dropped (quote failed)` : ''}`);
    }
    out.push('');
  }
  return out.join('\n');
}
