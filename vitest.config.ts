import { defineConfig } from 'vitest/config';

// `unit` runs offline in `pnpm check`; `live` needs network (`pnpm test:live`); `fixtures` needs the PDFs from
// `pnpm fixtures:pdf` in data/fixtures/pdf (`pnpm test:fixtures`).
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['**/*.test.ts'], exclude: ['**/node_modules/**', '**/*.live.test.ts', '**/*.fixtures.test.ts'] } },
      { test: { name: 'live', include: ['**/*.live.test.ts'], exclude: ['**/node_modules/**'] } },
      { test: { name: 'fixtures', include: ['**/*.fixtures.test.ts'], exclude: ['**/node_modules/**'] } },
    ],
  },
});
