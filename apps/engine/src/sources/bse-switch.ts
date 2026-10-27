/** D90: the line every skipped BSE step logs while `bse.enabled: false` (shadow run with NSE only, until Milind turns BSE on). */
export const BSE_OFF = 'BSE off (config/sources.yaml bse.enabled: false)';

/**
 * Runs a BSE-only step when BSE is on; otherwise logs one line and returns `skipped` without running it. `enabled` is a
 * boolean (false = BSE off in config) or the reason it is not used now (D92: e.g. not in this serve slot).
 */
export async function bseStage<T>(enabled: boolean | string, what: string, run: () => Promise<T>, skipped: T, log: (m: string) => void = console.error): Promise<T> {
  if (enabled === true) return run();
  log(`${enabled === false ? BSE_OFF : enabled}: ${what} skipped`);
  return skipped;
}
