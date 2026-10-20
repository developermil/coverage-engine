/** §7 / D18. Paths are relative to the store root; one blob per sha256 (D21). */
export interface BlobStore {
  /** Stores bytes under their sha256; `written` is 0 when the blob already exists. */
  put(sha256: string, bytes: Uint8Array): Promise<{ path: string; written: number }>;
  get(path: string): Promise<Uint8Array>;
  exists(sha256: string): Promise<boolean>;
}
