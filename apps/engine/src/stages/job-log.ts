export interface JobRunResult {
  ok: boolean;
  nIn: number;
  nOut: number;
  error: string | null;
}

/** §1: every stage writes one `job_run` row. */
export interface JobLog {
  startJob(stage: string): Promise<number>;
  finishJob(id: number, result: JobRunResult): Promise<void>;
}

export interface StageReport extends JobRunResult {
  jobRunId: number;
}

/** In-memory JobLog for tests. */
export class MemoryJobLog implements JobLog {
  readonly jobRuns: ({ id: number; stage: string } & Partial<JobRunResult>)[] = [];

  async startJob(stage: string): Promise<number> {
    this.jobRuns.push({ id: this.jobRuns.length + 1, stage });
    return this.jobRuns.length;
  }
  async finishJob(id: number, result: JobRunResult): Promise<void> {
    Object.assign(this.jobRuns[id - 1]!, result);
  }
}
