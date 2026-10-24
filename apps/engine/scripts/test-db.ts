// `pnpm test:db` (B-14b): the `db` vitest project on a separate database ce_test in the docker-compose Postgres. Creates it
// if missing, regenerates the client, applies the migrations, then runs the tests with DATABASE_URL pointing at it. Not part of `pnpm check`.
import { spawnSync } from 'node:child_process';
import { createDb, loadEnv } from '@ce/db';

loadEnv();
const base = new URL(process.env.DATABASE_URL ?? '');
const test = new URL(base);
test.pathname = '/ce_test';

const admin = createDb();
try {
  const found = await admin.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM pg_database WHERE datname = 'ce_test'`);
  if (!found.length) await admin.$executeRawUnsafe('CREATE DATABASE ce_test');
} finally {
  await admin.$disconnect();
}

const env = { ...process.env, DATABASE_URL: test.href };
const run = (cmd: string, args: string[]) => {
  const r = spawnSync([cmd, ...args].join(' '), { stdio: 'inherit', env, shell: true }); // pnpm is a .cmd on Windows
  if (r.status !== 0) process.exit(r.status ?? 1);
};
run('pnpm', ['--filter', '@ce/db', 'exec', 'prisma', 'generate']); // the client must match this branch's schema
run('pnpm', ['--filter', '@ce/db', 'migrate:deploy']);
run('pnpm', ['exec', 'vitest', 'run', '--project', 'db', '--silent=false', ...process.argv.slice(2)]);
