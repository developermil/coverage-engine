import { defineConfig } from 'vitest/config';

// `unit` runs offline in `pnpm check`; `live` needs network (`pnpm test:live`); `fixtures` needs the PDFs from
// `pnpm fixtures:pdf` in data/fixtures/pdf (`pnpm test:fixtures`); `db` needs the docker Postgres (`pnpm test:db`, database ce_test).
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['**/*.test.ts'], exclude: ['**/node_modules/**', '**/*.live.test.ts', '**/*.fixtures.test.ts', '**/*.db.test.ts'] } },
      { test: { name: 'live', include: ['**/*.live.test.ts'], exclude: ['**/node_modules/**'] } },
      { test: { name: 'fixtures', include: ['**/*.fixtures.test.ts'], exclude: ['**/node_modules/**'] } },
      { test: { name: 'db', include: ['**/*.db.test.ts'], exclude: ['**/node_modules/**'], fileParallelism: false } },
    ],
  },
});
