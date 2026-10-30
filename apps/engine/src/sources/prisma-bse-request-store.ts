import type { PrismaClient } from '@ce/db';
import { API_HOST, type BseDayUsage, type BseRequestStore, PAUSE_STATUSES, pauseReasonOf, slotLabel, WWW_HOST } from './bse-budget.ts';

type Db = Pick<PrismaClient, 'bseRequest' | '$transaction'>;
const day = (date: string) => new Date(`${date}T00:00:00Z`);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** D92: the BSE budget ledger in Postgres (D113: a 403 or a no-response, status 0, pauses the IST day). `reserve` counts and inserts under one advisory lock, so two jobs cannot both take the last request. */
export class PrismaBseRequestStore implements BseRequestStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  reserve(r: { date: string; host: string; cap: number; url: string; job: string | null; slot: string | null }): Promise<{ id: number } | { refused: 'cap' | 'paused' }> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(92)`;
      if (await tx.bseRequest.count({ where: { istDate: day(r.date), status: { in: PAUSE_STATUSES } } })) return { refused: 'paused' as const };
      if ((await tx.bseRequest.count({ where: { istDate: day(r.date), host: r.host } })) >= r.cap) return { refused: 'cap' as const };
      const row = await tx.bseRequest.create({ data: { istDate: day(r.date), host: r.host, url: r.url, job: r.job, slot: r.slot }, select: { id: true } });
      return { id: row.id };
    });
  }

  async settle(id: number, status: number): Promise<void> {
    await this.db.bseRequest.update({ where: { id }, data: { status } });
  }

  async usage(date: string): Promise<BseDayUsage> {
    const rows = await this.db.bseRequest.findMany({ where: { istDate: day(date) }, select: { host: true, status: true, at: true, job: true, slot: true }, orderBy: { id: 'asc' } });
    const block = rows.find((x) => x.status !== null && PAUSE_STATUSES.includes(x.status));
    return { date, api: rows.filter((x) => x.host === API_HOST).length, www: rows.filter((x) => x.host === WWW_HOST).length, blockedAt: block?.at ?? null, blockedBy: block ? slotLabel(block.job, block.slot) : null, pauseReason: pauseReasonOf(block?.status) };
  }

  async days(from: string) {
    const rows = await this.db.bseRequest.findMany({ where: { istDate: { gte: day(from) } }, orderBy: { id: 'asc' } });
    return [...Map.groupBy(rows, (r) => ymd(r.istDate))].sort(([a], [b]) => a.localeCompare(b)).map(([date, rs]) => {
      const block = rs.find((x) => x.status !== null && PAUSE_STATUSES.includes(x.status));
      const bySlot: Record<string, number> = {};
      for (const x of rs) bySlot[slotLabel(x.job, x.slot)] = (bySlot[slotLabel(x.job, x.slot)] ?? 0) + 1;
      return { date, api: rs.filter((x) => x.host === API_HOST).length, www: rs.filter((x) => x.host === WWW_HOST).length, blockedAt: block?.at ?? null, blockedBy: block ? slotLabel(block.job, block.slot) : null, pauseReason: pauseReasonOf(block?.status), bySlot };
    });
  }
}
