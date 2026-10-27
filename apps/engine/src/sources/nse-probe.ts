import { BlockStop, noCooldown, type PoliteClient, type PoliteClientOptions, RequestCapError } from './http.ts';
import { NseRefusedError, type NseSource } from './nse.ts';

/**
 * `ce nse probe` client overrides. --no-cooldown: the first 403 stops the run (D66). --max-nse <n> (D97): at most n
 * www.nseindia.com requests, warm-up included, and no retries, so a capped probe sends exactly what it says.
 */
export function probeOverrides(o: { noCooldown: boolean; maxNse: number | undefined }): Partial<PoliteClientOptions> {
  return {
    ...(o.noCooldown ? noCooldown(new BlockStop()) : {}),
    ...(o.maxNse !== undefined ? { retries: 0, maxRequests: { 'www.nseindia.com': o.maxNse } } : {}),
  };
}

/** B-19 probe: homepage warm-up, then ≤ 3 all-company announcement calls; a call over --max-nse is not sent and ends it. */
export async function runNseProbe(o: { nse: NseSource; http: PoliteClient; day: string; prev: string; log?: (m: string) => void }): Promise<number> {
  const { nse, http, day, prev, log = (m) => console.error(m) } = o;
  const counts = () => `requests www.nseindia.com=${http.requests('www.nseindia.com')} nsearchives.nseindia.com=${http.requests('nsearchives.nseindia.com')}`;
  try {
    await nse.warmUp();
    log(`warm-up ok (${nse.sessionReused() ? 'stored session reused, 0 requests' : 'homepage'}); cookies set: ${http.cookieNames().join(', ') || 'none'}`);
    const one = await nse.announcements('', day, day);
    const days = (rows: { sort_date?: string | null; an_dt?: string | null }[]) =>
      [...new Set(rows.map((r) => (r.sort_date ?? r.an_dt ?? '').slice(0, 10)))].sort().join(',');
    log(`1) all companies ${day}: ${one.length} rows; days ${days(one)}; symbols ${new Set(one.map((r) => r.symbol)).size}`);
    log(`   fields: ${Object.keys(one[0] ?? {}).join(', ')}`);
    for (const r of one.slice(0, 2)) log(`   sample: ${JSON.stringify(r).slice(0, 600)}`);
    const two = await nse.announcements('', prev, day);
    log(`2) all companies ${prev}..${day}: ${two.length} rows; days ${days(two)}`);
    const sym = await nse.announcements('HDFCBANK', prev, day);
    log(`3) HDFCBANK ${prev}..${day}: ${sym.length} rows; in call 1: ${one.filter((r) => r.symbol === 'HDFCBANK').length}`);
    log(counts());
    return 0;
  } catch (err) {
    if (err instanceof RequestCapError) {
      log(`cap reached (not sent): ${err.message}`);
      log(counts());
      return 0;
    }
    log(`${err instanceof NseRefusedError ? 'STOP: ' : ''}${err instanceof Error ? err.message : String(err)}`);
    log(counts());
    return 1;
  }
}
