import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const MAX_RPS = 0.5; // CLAUDE.md: ≤ 0.5 req/s per source
const rps = z.number().positive().max(MAX_RPS);

const SourcesConfig = z.object({
  bse: z.object({
    enabled: z.boolean().default(true),
    rps,
    user_agent: z.string().min(1),
    hosts: z.record(z.string(), rps).default({}),
  }),
});
export type SourcesConfig = z.infer<typeof SourcesConfig>;

export function parseSourcesConfig(text: string): SourcesConfig {
  const r = SourcesConfig.safeParse(parse(text));
  if (!r.success) throw new Error(`config/sources.yaml: ${z.prettifyError(r.error)}`);
  return r.data;
}

const DEFAULT_PATH = new URL('../../../../config/sources.yaml', import.meta.url);

export const loadSourcesConfig = (path: URL | string = DEFAULT_PATH) => parseSourcesConfig(readFileSync(path, 'utf8'));

/** req/s → ms between requests. */
export const intervalMs = (rps: number) => Math.ceil(1000 / rps);
