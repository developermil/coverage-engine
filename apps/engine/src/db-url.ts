import { parseArgs } from 'node:util';
import { loadEnv } from '@ce/db';

const DB_NAME = /^[a-z0-9_]+$/;

/** `ce --db <name>`: the same server, user and params, another database. The URL is never printed. */
export function withDbName(databaseUrl: string, name: string): string {
  if (!DB_NAME.test(name)) throw new Error('--db: the database name must match [a-z0-9_]+');
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.href;
}

export const dbOption = (argv: string[]): string | undefined =>
  parseArgs({ args: argv, allowPositionals: true, strict: false, options: { db: { type: 'string' } } }).values.db as string | undefined;

/** Swaps the database name in DATABASE_URL before Prisma loads (loadEnv does not override a var that is already set). */
export function applyDbOption(argv: string[]): void {
  const name = dbOption(argv);
  if (name === undefined) return;
  loadEnv();
  process.env.DATABASE_URL = withDbName(process.env.DATABASE_URL ?? '', name);
}
