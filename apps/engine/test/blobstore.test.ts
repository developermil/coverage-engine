import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalBlobStore } from '../src/blob/local.ts';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const countFiles = (dir: string): number =>
  readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countFiles(join(dir, e.name)) : 1), 0);

describe('LocalBlobStore (B-05, D18)', () => {
  it('stores bytes content-addressed once; a second put writes 0 bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ce-blob-'));
    const store = new LocalBlobStore(dir);
    const bytes = new TextEncoder().encode('%PDF-1.7 hello');
    const h = sha(bytes);
    expect(await store.exists(h)).toBe(false);
    const first = await store.put(h, bytes);
    expect(first).toEqual({ path: `${h.slice(0, 2)}/${h}`, written: bytes.length });
    expect(await store.put(h, bytes)).toEqual({ path: first.path, written: 0 });
    expect(await store.exists(h)).toBe(true);
    expect(await store.get(first.path)).toEqual(bytes);
    expect(countFiles(dir)).toBe(1);
  });

  it('rejects bytes that do not match the given sha256', async () => {
    const store = new LocalBlobStore(mkdtempSync(join(tmpdir(), 'ce-blob-')));
    await expect(store.put('0'.repeat(64), new Uint8Array([1, 2, 3]))).rejects.toThrow(/sha256 mismatch/);
  });
});
