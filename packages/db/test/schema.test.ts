import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkgDir = fileURLToPath(new URL('../', import.meta.url));
const migrationsDir = new URL('../prisma/migrations/', import.meta.url);

// 04-spec §3. Tenant tables arrive with B-26.
const SPEC_TABLES = [
  'analysis', 'digest', 'document', 'extraction', 'job_run',
  'llm_spend_daily', 'metric', 'price_daily', 'signal', 'stock',
];

const migrationSql = () =>
  readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => readFileSync(new URL(`${d.name}/migration.sql`, migrationsDir), 'utf8'))
    .join('\n');

describe('database schema (B-01)', () => {
  it('migrations create exactly the 10 §3 tables', () => {
    const created = [...migrationSql().matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1]);
    expect(created.sort()).toEqual(SPEC_TABLES);
  });

  it('analysis is keyed by (doc_sha256, prompt_id, prompt_version, model, scope)', () => {
    expect(migrationSql()).toMatch(
      /CREATE UNIQUE INDEX "\w+" ON "analysis"\("doc_sha256", "prompt_id", "prompt_version", "model", "scope"\)/,
    );
  });

  it('committed migration matches schema.prisma', () => {
    const generated = execSync(
      'pnpm exec prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script',
      { cwd: pkgDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    expect(migrationSql().trim()).toBe(generated.trim());
  }, 180_000); // prisma CLI is slow when the full unit suite runs in parallel
});
