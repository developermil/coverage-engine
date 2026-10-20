import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BlobStore } from './types.ts';

/** Content-addressed files under `root` (BLOB_DIR), sharded by the first two hex chars: ab/abcd…. */
export class LocalBlobStore implements BlobStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private pathOf(sha256: string): string {
    return `${sha256.slice(0, 2)}/${sha256}`;
  }

  async exists(sha256: string): Promise<boolean> {
    return access(join(this.root, this.pathOf(sha256))).then(
      () => true,
      () => false,
    );
  }

  async put(sha256: string, bytes: Uint8Array): Promise<{ path: string; written: number }> {
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== sha256) throw new Error(`blob sha256 mismatch: expected ${sha256}, got ${actual}`);
    const path = this.pathOf(sha256);
    if (await this.exists(sha256)) return { path, written: 0 };
    const full = join(this.root, path);
    await mkdir(dirname(full), { recursive: true });
    const tmp = `${full}.tmp-${randomBytes(4).toString('hex')}`;
    await writeFile(tmp, bytes); // write then rename, so a crash never leaves a partial blob under its hash
    await rename(tmp, full);
    return { path, written: bytes.length };
  }

  async get(path: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(join(this.root, path)));
  }
}
