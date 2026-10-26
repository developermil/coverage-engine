// `pnpm db:migrate:named <name>`: prisma migrate deploy on another database of the same server (DATABASE_URL never printed).
import { spawnSync } from 'node:child_process';
import { applyDbOption } from '../src/db-url.ts';

const name = process.argv[2];
if (!name) {
  console.error('usage: node apps/engine/scripts/migrate-db.ts <db name>');
  process.exit(2);
}
applyDbOption(['--db', name]);
const r = spawnSync('pnpm', ['--filter', '@ce/db', 'migrate:deploy'], { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
