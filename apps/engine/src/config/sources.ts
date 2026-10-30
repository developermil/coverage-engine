import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const MAX_RPS = 0.5; // CLAUDE.md: ≤ 0.5 req/s per source
const rps = z.number().positive().max(MAX_RPS);

// After a 403 from one of these hosts: pause it `minutes`, retry once; at most `max_per_run` pauses per job run.
const cooldown = z
  .object({
    hosts: z.array(z.string()).default([]),
    minutes: z.number().positive().default(15),
    max_per_run: z.number().int().nonnegative().default(2),
  })
  .prefault({});

const SourcesConfig = z.object({
  bse: z.object({
    enabled: z.boolean().default(true),
    rps,
    user_agent: z.string().min(1),
    hosts: z.record(z.string(), rps).default({}),
    // B-31/D32: market-wide list paging; may only be slower than the host rate (enforced in bseClient).
    market_list_min_interval_ms: z.number().int().positive().default(10_000),
    market_list_max_requests: z.number().int().positive().default(40),
    market_list_overlap_min: z.number().nonnegative().default(10),
    cooldown,
    // D92: budgeted mode (both caps set): hard caps per host and IST day shared by every job, counted in bse_request
    daily_api_cap: z.number().int().nonnegative().optional(),
    daily_www_cap: z.number().int().nonnegative().optional(),
    sweep_crosscheck_max_api: z.number().int().nonnegative().default(5), // the D35 cross-check's share of the api cap, 05:30 sweep only; 0 = none (D107)
  }),
  // B-19 (D25): NSE, same polite rules; warm-up cookies only from the public homepage.
  nse: z.object({
    enabled: z.boolean().default(true),
    rps,
    user_agent: z.string().min(1),
    hosts: z.record(z.string(), rps).default({}),
    market_list_max_requests: z.number().int().positive().default(10),
    cooldown,
    // D115: weekday exchange holidays (IST YYYY-MM-DD): no price file is asked for on them or for them
    trading_holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).default([]),
  }).optional(), // absent = NSE off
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
