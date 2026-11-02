import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkgDir = fileURLToPath(new URL('../', import.meta.url));
const migrationsDir = new URL('../prisma/migrations/', import.meta.url);

// 04-spec §3, plus the §8 tenant tables (B-26).
const SPEC_TABLES = [
  'analysis', 'bse_request', 'card_feedback', 'digest', 'discover_mark', 'document', 'extraction', 'job_lock', 'job_run', // discover_mark: D32; job_lock: D36; bse_request: D92
  'llm_batch', 'llm_batch_item', // D81: Message Batches API submissions
  'llm_spend_daily', 'metric', 'price_daily', 'scenario', 'signal', 'stock', // scenario: B-15 cache (D71)
  'tenant', 'tenant_prompt', 'tenant_watchlist',
  // card_feedback: D120 analyst votes from reply emails
];

const migrationSql = () =>
  readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((name) => readFileSync(new URL(`${name}/migration.sql`, migrationsDir), 'utf8'))
    .join('\n');

const statements = (sql: string) =>
  sql
    .split(';')
    .map((s) => s.replace(/--.*$/gm, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

/**
 * Net effect of the migrations as a set of statements: `DROP INDEX "x"` removes the statement that created x, and
 * `ALTER TABLE "t" ADD COLUMN ...` appends the column to t's CREATE TABLE (after its columns, as a from-empty diff does).
 * Diffing a migrations directory needs a shadow database (Prisma 7), and unit tests run without one, so any
 * other change statement fails loudly here rather than being compared wrongly.
 */
function netStatements(sql: string): string[] {
  const out: string[] = [];
  for (const s of statements(sql)) {
    const drop = /^DROP INDEX "(\w+)"$/.exec(s);
    if (drop) {
      const i = out.findIndex((c) => c.includes(`INDEX "${drop[1]}" ON`));
      if (i < 0) throw new Error(`migration drops unknown index ${drop[1]}`);
      out.splice(i, 1);
    } else if (/^ALTER TABLE "\w+" ADD COLUMN /.test(s)) {
      // A fresh CREATE TABLE lists new columns last, before the constraints (schema.prisma field order).
      const [, table, column] = /^ALTER TABLE "(\w+)" ADD COLUMN (.+)$/.exec(s)!;
      const i = out.findIndex((c) => c.startsWith(`CREATE TABLE "${table}" (`));
      if (i < 0 || column!.includes(', ADD COLUMN')) throw new Error(`schema test can't replay "${s.slice(0, 60)}"`);
      out[i] = out[i]!.replace(/, CONSTRAINT "/, `, ${column}, CONSTRAINT "`);
    } else if (/^(CREATE|ALTER TABLE "\w+" ADD CONSTRAINT)\b/.test(s)) out.push(s);
    else throw new Error(`schema test can't replay "${s.slice(0, 60)}"; diff against a shadow database instead`);
  }
  return out.sort();
}

describe('database schema (B-01)', () => {
  it('migrations create exactly the 12 §3 tables + scenario (D71) + 3 §8 tenant tables + 2 batch tables (D81) + the BSE budget ledger (D92) + card_feedback (D120)', () => {
    const created = [...migrationSql().matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1]);
    expect(created.sort()).toEqual(SPEC_TABLES);
  });

  it('analysis is keyed by (doc_sha256, prompt_id, prompt_version, model, scope)', () => {
    expect(migrationSql()).toMatch(
      /CREATE UNIQUE INDEX "\w+" ON "analysis"\("doc_sha256", "prompt_id", "prompt_version", "model", "scope"\)/,
    );
  });

  it('scenario is keyed by (stock, signal_ids, prompt_id, prompt_version, model) (B-15)', () => {
    expect(migrationSql()).toMatch(/CREATE UNIQUE INDEX "\w+" ON "scenario"\("stock", "signal_ids", "prompt_id", "prompt_version", "model"\)/);
  });

  it('document.sha256 is indexed, not unique (D21: one blob per sha256, many rows)', () => {
    const sql = migrationSql();
    expect(sql).toMatch(/DROP INDEX "document_sha256_key"/);
    expect(sql).toMatch(/CREATE INDEX "document_sha256_idx" ON "document"\("sha256"\)/);
  });

  it('committed migrations match schema.prisma', () => {
    const generated = execSync(
      'pnpm exec prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script',
      { cwd: pkgDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    expect(netStatements(migrationSql())).toEqual(statements(generated).sort());
  }, 180_000); // prisma CLI is slow when the full unit suite runs in parallel
});
