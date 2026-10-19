import { defineConfig } from 'vitest/config';

// `unit` runs offline in `pnpm check`; `live` needs network and runs only via `pnpm test:live`.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['**/*.test.ts'], exclude: ['**/node_modules/**', '**/*.live.test.ts'] } },
      { test: { name: 'live', include: ['**/*.live.test.ts'], exclude: ['**/node_modules/**'] } },
    ],
  },
});
