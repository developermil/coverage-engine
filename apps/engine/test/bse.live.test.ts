import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BseSource, verifyWatchlist } from '../src/sources/bse.ts';
import type { FilingRef } from '../src/sources/types.ts';
import { parseWatchlistCsv } from '../src/watchlist/csv.ts';

// Live: hits bseindia.com at ≤ 0.5 req/s through one shared PoliteClient. Run with `pnpm test:live bse`.
const bse = new BseSource();
const rows = parseWatchlistCsv(readFileSync(new URL('../../../config/watchlist.csv', import.meta.url), 'utf8'));
const SAMPLES = ['INFY', 'LT', 'ITC'];
const found: FilingRef[] = [];

describe('BSE live (B-03)', () => {
  it('every watchlist BSE code returns the CSV ISIN (20/20, D19)', async () => {
    const { day, url, bytes, sha256, skipped, master } = await bse.fetchMaster();
    console.log(`bhavcopy downloaded from BSE: ${url} ${bytes} bytes sha256=${sha256}; not yet published: ${skipped.join(', ') || 'none'}`);
    const r = verifyWatchlist(rows, master);
    console.log(`bhavcopy ${day}: verified ${r.verified.length}/${rows.length}, mismatches ${r.mismatches.length}, no ISIN ${r.noIsin.length}, name warnings ${r.nameWarnings.length}`);
    for (const w of r.nameWarnings) console.warn(`name warning ${w.bseCode}: CSV "${w.csvName}" vs BSE "${w.bseName}"`);
    if (r.noIsin.length) throw new Error(`STOP, ask the founder: BSE returned no ISIN for ${r.noIsin.join(', ')}`);
    expect(r.mismatches).toEqual([]);
    expect(r.verified).toHaveLength(rows.length);
  }, 60_000);

  it('lists ≥ 1 filing for 3 of 3 sample stocks', async () => {
    const since = new Date(Date.now() - 30 * 86_400_000);
    for (const [i, sym] of SAMPLES.entries()) {
      const row = rows.find((r) => r.nseSymbol === sym)!;
      const refs = await bse.listFilings({ ...row, id: i + 1, active: true }, since);
      console.log(`${sym} (${row.bseCode}): ${refs.length} filings since ${since.toISOString().slice(0, 10)}`);
      expect(refs.length).toBeGreaterThanOrEqual(1);
      found.push(...refs);
    }
  }, 120_000);

  it('downloads 1 PDF and logs its sha256', async () => {
    const ref = found[0];
    expect(ref, 'no filing listed by the previous test').toBeDefined();
    const bytes = await bse.download(ref!);
    console.log(`downloaded ${ref!.url} ${bytes.length} bytes sha256=${createHash('sha256').update(bytes).digest('hex')}`);
    expect(bytes.length).toBeGreaterThan(0);
  }, 60_000);
});
