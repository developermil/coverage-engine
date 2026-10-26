import { describe, expect, it } from 'vitest';
import { dbOption, withDbName } from '../src/db-url.ts';

describe('ce --db <name>', () => {
  const base = 'postgresql://ce:secret@localhost:5433/ce?schema=public&sslmode=disable';

  it('changes only the database name in the URL', () => {
    const u = new URL(withDbName(base, 'ce_nse26'));
    const b = new URL(base);
    expect(u.pathname).toBe('/ce_nse26');
    for (const k of ['protocol', 'username', 'password', 'host', 'search'] as const) expect(u[k]).toBe(b[k]);
  });

  it('rejects a name outside [a-z0-9_] without echoing the URL', () => {
    for (const bad of ['', 'CE', 'ce-x', 'ce/x', 'ce?x=1', 'ce;drop', '../ce']) {
      expect(() => withDbName(base, bad)).toThrow(/--db/);
      try {
        withDbName(base, bad);
      } catch (e) {
        expect(String(e)).not.toContain('secret');
      }
    }
  });

  it('reads --db and --db=name from argv; none = undefined', () => {
    expect(dbOption(['discover', '--db', 'ce_b27', '--source', 'nse'])).toBe('ce_b27');
    expect(dbOption(['--db=ce_test', 'digest'])).toBe('ce_test');
    expect(dbOption(['discover'])).toBeUndefined();
  });
});
