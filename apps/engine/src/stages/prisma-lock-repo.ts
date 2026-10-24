import type { PrismaClient } from '@ce/db';
import type { LockRepo, LockRow } from './run-lock.ts';

type Db = Pick<PrismaClient, 'jobLock'>;
// timestamptz keeps microseconds and a Date only milliseconds, so a row not written by us matches on its millisecond.
const holder = (r: LockRow) => ({ name: r.name, pid: r.pid, startedAt: { gte: r.startedAt, lt: new Date(r.startedAt.getTime() + 1) } });

export class PrismaLockRepo implements LockRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async insert(row: LockRow): Promise<boolean> {
    return (await this.db.jobLock.createMany({ data: [row], skipDuplicates: true })).count === 1;
  }
  async get(name: string): Promise<LockRow | null> {
    return this.db.jobLock.findUnique({ where: { name } });
  }
  async replace(old: LockRow, row: LockRow): Promise<boolean> {
    return (await this.db.jobLock.updateMany({ where: holder(old), data: row })).count === 1;
  }
  async heartbeat(row: LockRow, at: Date): Promise<void> {
    await this.db.jobLock.updateMany({ where: holder(row), data: { heartbeatAt: at } });
  }
  async release(row: LockRow): Promise<void> {
    await this.db.jobLock.deleteMany({ where: holder(row) });
  }
}
