import type { PrismaClient } from '@ce/db';
import { type BseDayUsage, istDate } from '../sources/bse-budget.ts';
import { PrismaBseRequestStore } from '../sources/prisma-bse-request-store.ts';

const DAY = 86_400_000;
const IST_MS = 330 * 60_000;

/** One IST day of the shadow run (D92): BSE requests by host and slot, the day's first 403, XBRL ingested, filings only BSE had. */
export interface ShadowDay extends BseDayUsage {
  bySlot: Record<string, number>;
  xbrlIngested: number;
  bseOnly: string[];
}

/** The last `days` IST days ending today, oldest first. */
export function lastIstDays(now: Date, days: number): string[] {
  return Array.from({ length: days }, (_, i) => istDate(new Date(now.getTime() - (days - 1 - i) * DAY)));
}

/** `ce shadow-report --days N`: a markdown table, one row per IST day, then totals and the BSE-only filings. */
export function renderShadowReport(days: ShadowDay[], caps: { api: number; www: number }, n: number): string[] {
  const hhmm = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(11, 16);
  const lines = [
    `shadow report: last ${n} IST day(s); caps api ${caps.api} / www ${caps.www} per day`,
    '| IST day | api | www | by slot | blocked | XBRL ingested | only on BSE |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const d of days) {
    const slots = Object.entries(d.bySlot).map(([k, v]) => `${k}: ${v}`).join(', ') || '-';
    const blocked = d.blockedAt ? `yes, ${hhmm(d.blockedAt)} IST (${d.blockedBy})` : 'no';
    lines.push(`| ${d.date} | ${d.api} | ${d.www} | ${slots} | ${blocked} | ${d.xbrlIngested} | ${d.bseOnly.length} |`);
  }
  const sum = (f: (d: ShadowDay) => number) => days.reduce((s, d) => s + f(d), 0);
  lines.push(
    `total: api ${sum((d) => d.api)}, www ${sum((d) => d.www)}, blocked days ${days.filter((d) => d.blockedAt).length} of ${days.length}, ` +
      `XBRL ingested ${sum((d) => d.xbrlIngested)}, filings only on BSE ${sum((d) => d.bseOnly.length)}`,
  );
  for (const d of days) for (const b of d.bseOnly) lines.push(`  only on BSE ${d.date}: ${b}`);
  return lines;
}

type Db = Pick<PrismaClient, 'bseRequest' | 'jobRun' | 'document' | '$transaction'>;

/** The rows from Postgres: bse_request per day, xbrl job_runs' n_out by IST start day, BSE documents no NSE copy was linked to. */
export async function loadShadowDays(db: Db, now: Date, n: number): Promise<ShadowDay[]> {
  const dates = lastIstDays(now, n);
  const usage = new Map((await new PrismaBseRequestStore(db).days(dates[0]!)).map((d) => [d.date, d]));
  const from = new Date(`${dates[0]}T00:00:00+05:30`);
  const xbrl = await db.jobRun.findMany({ where: { stage: 'xbrl', startedAt: { gte: from } }, select: { startedAt: true, nOut: true } });
  const bseDocs = await db.document.findMany({
    where: { source: 'bse', docType: { not: 'OTHER' }, discoveredAt: { gte: from }, dupOfId: null, dups: { none: { source: 'nse' } } },
    include: { stock: { select: { nseSymbol: true, bseCode: true } } },
    orderBy: { id: 'asc' },
  });
  return dates.map((date) => {
    const u = usage.get(date);
    return {
      date,
      api: u?.api ?? 0,
      www: u?.www ?? 0,
      bySlot: u?.bySlot ?? {},
      blockedAt: u?.blockedAt ?? null,
      blockedBy: u?.blockedBy ?? null,
      pauseReason: u?.pauseReason ?? null,
      xbrlIngested: xbrl.filter((j) => istDate(j.startedAt) === date).reduce((s, j) => s + j.nOut, 0),
      bseOnly: bseDocs.filter((d) => istDate(d.discoveredAt) === date).map((d) => `${d.stock.nseSymbol ?? d.stock.bseCode} ${d.docType} filed ${istDate(d.filedAt)} (#${d.id})`),
    };
  });
}
