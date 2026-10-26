import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PrismaClient } from '@ce/db';
import type { XbrlQuarter } from '../sources/bse.ts';
import type { HistoryRepo, ListCache, SkipLedger } from './history-backfill.ts';
import { PrismaJobLog } from './prisma-job-log.ts';

type Db = Pick<PrismaClient, 'metric' | 'jobRun'>;

export class PrismaHistoryRepo extends PrismaJobLog implements HistoryRepo {
  private readonly metric: Db['metric'];

  constructor(db: Db) {
    super(db);
    this.metric = db.metric;
  }

  async storedXbrlQuarters(stockIds: number[]): Promise<Map<number, Set<string>>> {
    const rows = await this.metric.findMany({ where: { stockId: { in: stockIds }, method: 'xbrl' }, distinct: ['stockId', 'periodEnd'], select: { stockId: true, periodEnd: true } });
    const out = new Map<number, Set<string>>();
    for (const r of rows) (out.get(r.stockId) ?? out.set(r.stockId, new Set()).get(r.stockId)!).add(r.periodEnd.toISOString().slice(0, 10));
    return out;
  }
}

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};
const writeJson = (path: string, v: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(v, null, 1));
};

/** Lists saved as `<dir>/<IST yyyymmdd>/<scrip>.json` (gitignored data/); another day's file is not read. */
export class FileListCache implements ListCache {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  get(bseCode: string): XbrlQuarter[] | null {
    const v = readJson(join(this.dir, `${bseCode}.json`));
    return Array.isArray(v) ? (v as (XbrlQuarter & { filedAt: string })[]).map((q) => ({ ...q, filedAt: new Date(q.filedAt) })) : null;
  }

  put(bseCode: string, quarters: XbrlQuarter[]): void {
    writeJson(join(this.dir, `${bseCode}.json`), quarters);
  }
}

/** `<scrip>|<period end>` → the parser's reason, in one JSON file. */
export class FileSkipLedger implements SkipLedger {
  private readonly map: Record<string, string>;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
    const v = readJson(path);
    this.map = v && typeof v === 'object' ? (v as Record<string, string>) : {};
  }

  get(key: string): string | undefined {
    return this.map[key];
  }

  set(key: string, reason: string): void {
    this.map[key] = reason;
    writeJson(this.path, this.map);
  }
}
