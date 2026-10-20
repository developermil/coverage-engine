import type { PrismaClient } from '@ce/db';
import type { JobLog, JobRunResult } from './job-log.ts';

type Db = Pick<PrismaClient, 'jobRun'>;

export class PrismaJobLog implements JobLog {
  protected readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async startJob(stage: string): Promise<number> {
    return (await this.db.jobRun.create({ data: { stage } })).id;
  }
  async finishJob(id: number, r: JobRunResult): Promise<void> {
    await this.db.jobRun.update({ where: { id }, data: { endedAt: new Date(), ok: r.ok, nIn: r.nIn, nOut: r.nOut, error: r.error } });
  }
}
