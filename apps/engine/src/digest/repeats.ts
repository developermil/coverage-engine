import type { PrismaClient } from '@ce/db';
import { SCORE_TOP_TYPES } from '../signals/score.ts';
import type { DigestCard, DigestJSON } from './digest-json.ts';

/** D119: what a tenant's previous sent digest showed. `cards` null = a row from before D119 (counts only). */
export interface PrevDigest {
  date: string; // YYYY-MM-DD
  sentAt: Date;
  cards: { symbol: string; score: number; firstShown?: string | null }[] | null;
}

/** D119 / D102: the signals that count toward a card's score: the first of each type in card order, at most 3. */
export function scoringSignals(c: DigestCard): DigestCard['signals'] {
  const seen = new Set<string>();
  return c.signals.filter((s) => !seen.has(s.ruleId) && seen.add(s.ruleId)).slice(0, SCORE_TOP_TYPES);
}

/** D104: a signal's time is its filing time, else its detection time. */
const signalTime = (s: DigestCard['signals'][number]) => new Date(s.filedAt ?? s.detectedAt).getTime();
/** The digest date's IST day start: the cutoff when the tenant has no previous sent digest. */
const istDayStart = (forDate: string) => new Date(`${forDate}T00:00:00+05:30`).getTime();

/**
 * D119: a card is NEW when a signal that counts toward its score was filed on or after the tenant's previous sent digest
 * (none → the digest date's IST day start), or its score rose since that digest (a card not on it rose from nothing);
 * else REPEAT. Cards are never dropped or reordered; renderers collapse a REPEAT to one line.
 */
export function markRepeats(d: DigestJSON, prev: PrevDigest | null): DigestJSON {
  const cutoff = prev ? prev.sentAt.getTime() : istDayStart(d.forDate);
  return {
    ...d,
    cards: d.cards.map((c) => {
      const before = prev?.cards?.find((p) => p.symbol === c.stock.symbol);
      const filedNew = scoringSignals(c).some((s) => signalTime(s) >= cutoff);
      const rose = prev?.cards ? c.score > (before?.score ?? 0) : false;
      if (filedNew || rose) return { ...c, seen: 'new' as const, firstShown: d.forDate };
      return { ...c, seen: 'repeat' as const, firstShown: before ? (before.firstShown ?? prev!.date) : null };
    }),
  };
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
type Row = { forDate: Date; sentEmailAt: Date | null; footer: unknown };

const cardList = (v: unknown): PrevDigest['cards'] => {
  if (!Array.isArray(v)) return null;
  return v.flatMap((x) => (x && typeof x === 'object' && typeof x.symbol === 'string' && typeof x.score === 'number'
    ? [{ symbol: x.symbol, score: x.score, ...('firstShown' in x ? { firstShown: typeof x.firstShown === 'string' ? x.firstShown : null } : {}) }]
    : []));
};

/** D119: per tenant key (`-` = no tenants), its latest digest sent before `forDate` (D109 rows keep `footer.tenants`). */
export function previousDigests(rows: Row[], forDate: string): Map<string, PrevDigest> {
  const out = new Map<string, PrevDigest>();
  const sent = rows.filter((r): r is Row & { sentEmailAt: Date } => r.sentEmailAt !== null && ymd(r.forDate) < forDate)
    .sort((a, b) => b.forDate.getTime() - a.forDate.getTime());
  for (const r of sent) {
    const tenants = r.footer && typeof r.footer === 'object' && 'tenants' in r.footer ? r.footer.tenants : null;
    if (!tenants || typeof tenants !== 'object') continue;
    for (const [key, entry] of Object.entries(tenants as Record<string, unknown>)) {
      if (out.has(key)) continue;
      out.set(key, { date: ymd(r.forDate), sentAt: r.sentEmailAt, cards: entry && typeof entry === 'object' && 'list' in entry ? cardList(entry.list) : null });
    }
  }
  return out;
}

/** The last 30 days of digest rows: enough to find each tenant's previous sent digest. */
export async function loadPreviousDigests(db: Pick<PrismaClient, 'digest'>, forDate: string): Promise<Map<string, PrevDigest>> {
  const day = new Date(`${forDate}T00:00:00Z`);
  const rows = await db.digest.findMany({
    where: { forDate: { lt: day, gte: new Date(day.getTime() - 30 * 86_400_000) }, sentEmailAt: { not: null } },
    select: { forDate: true, sentEmailAt: true, footer: true },
  });
  return previousDigests(rows, forDate);
}
