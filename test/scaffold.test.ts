import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

describe('repo scaffold (B-01)', () => {
  const pkg = JSON.parse(read('package.json'));

  it('pins pnpm 12.14.0 and Node 24', () => {
    expect(pkg.packageManager).toBe('pnpm@12.14.0');
    expect(pkg.engines.node).toBe('>=24 <25');
    expect(read('.nvmrc').trim()).toBe('24');
  });

  it('has the pnpm scripts used by done_when', () => {
    for (const script of ['check', 'lint', 'typecheck', 'test', 'test:live', 'db:up', 'db:down', 'db:migrate']) {
      expect(pkg.scripts, script).toHaveProperty(script);
    }
  });

  it('keeps Docker data in named volumes, never bind mounts', () => {
    const compose = parse(read('docker-compose.yml'));
    const named = Object.keys(compose.volumes ?? {});
    expect(named).toContain('ce_pgdata');
    for (const [name, service] of Object.entries<{ volumes?: string[] }>(compose.services)) {
      for (const mount of service.volumes ?? []) {
        const source = mount.split(':')[0] ?? '';
        expect(named, `${name} mounts ${source}`).toContain(source);
      }
    }
    expect(compose.services.postgres.image).toBe('postgres:16');
  });
});
