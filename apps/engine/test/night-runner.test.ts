import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = new URL('../../../scripts/night-2026-10-26.sh', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** Runs the night script with a fake `ce` that logs its arguments and answers a 403 on the step whose args match `block`. */
function night(block: string | null) {
  const dir = mkdtempSync(join(tmpdir(), 'night-'));
  const calls = join(dir, 'calls.txt');
  const fake = join(dir, 'fake-ce.sh');
  writeFileSync(
    fake,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> '${calls.replaceAll('\\', '/')}'`,
      'case "$*" in',
      `  *"${block ?? '__never__'}"*) echo "discover bse: job_run 1 ok=false note=403 blocked by api.bseindia.com (ref 18.x)"; echo "api.bseindia.com requests: 3"; exit 1;;`,
      '  *backfill-history*--dry-run*) echo "backfill-history plan: 8 quarters; stocks 50: complete 47, no BSE code 0, to fetch 3";;',
      '  *) echo "www.bseindia.com requests: 4; api.bseindia.com requests: 2";;',
      'esac',
    ].join('\n'),
  );
  const r = spawnSync('bash', [SCRIPT], { env: { ...process.env, CE: `bash ${fake.replaceAll('\\', '/')}`, LOGDIR: dir.replaceAll('\\', '/'), SKIP_WAIT: '1' }, encoding: 'utf8' });
  const lines = readFileSync(calls, 'utf8').trim().split('\n');
  return { r, lines, summary: readFileSync(join(dir, 'night-summary.md'), 'utf8') };
}

// Each case spawns bash ~9 times; on Windows that alone can pass vitest's 5 s default.
describe('night runner control flow (fake ce)', { timeout: 30_000 }, () => {
  it('a 403 in step 1 stops every later BSE step; the summary says STOPPED with the count reached', () => {
    const { r, lines, summary } = night('--source bse');
    expect(r.status).toBe(0);
    expect(lines).toHaveLength(2); // step 1, then only the 0-request coverage dry run
    expect(lines[0]).toBe('--db ce_nse26 discover --source bse --max-api 10 --no-cooldown');
    expect(lines[1]).toMatch(/backfill-history --quarters 8 --stocks \S+ --dry-run$/);
    expect(summary).toMatch(/\*\*STOPPED\*\* after a 403\/block in step `bse-crosscheck`; no later BSE step ran\. Steps run: 1 of 8\./);
    expect(summary).toContain('- bse-crosscheck: api.bseindia.com requests: 3');
  });

  it('with no block, all 8 steps run in order with --no-cooldown and the caps, then the coverage count', () => {
    const { lines, summary } = night(null);
    expect(lines.map((l) => l.split(' ').slice(2, 4).join(' '))).toEqual([
      'discover --source', 'discover --compare', 'xbrl probe', 'backfill-history --quarters', 'backfill-history --quarters',
      'backfill-history --quarters', 'backfill-history --quarters', 'backfill-history --quarters', 'backfill-history --quarters',
    ]);
    for (const l of lines.slice(0, 8)) expect(l).toMatch(/^--db ce_nse26 .* --no-cooldown$/);
    for (const l of lines.slice(3, 8)) expect(l).toContain('--max-api 10 --max-www 130');
    expect(lines[1]).toContain('--compare HDFCBANK,BAJFINANCE,SBILIFE,ANGELONE,CANFINHOME --compare-day 2026-10-26 --max-api 10');
    expect(new Set(lines[8]!.split('--stocks ')[1]!.split(' ')[0]!.split(',')).size).toBe(50);
    expect(summary).toContain('Completed: 8 of 8 steps, 0 blocks.');
    expect(summary).toContain('stocks complete (>= 8 quarters) of the 50: 47 / 50');
  });

  it('a 403 in backfill run 2 stops runs 3-5', () => {
    const { lines, summary } = night('--stocks AXISBANK');
    expect(lines).toHaveLength(6); // steps 1-3, backfill 1-2, coverage
    expect(summary).toContain('step `backfill-2`');
  });
});
