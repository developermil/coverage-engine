/** D90: the line every skipped BSE step logs while `bse.enabled: false` (shadow run with NSE only, until Milind turns BSE on). */
export const BSE_OFF = 'BSE off (config/sources.yaml bse.enabled: false)';

/** Runs a BSE-only step when BSE is on; when off, logs one line and returns `skipped` without running it. */
export async function bseStage<T>(enabled: boolean, what: string, run: () => Promise<T>, skipped: T, log: (m: string) => void = console.error): Promise<T> {
  if (enabled) return run();
  log(`${BSE_OFF}: ${what} skipped`);
  return skipped;
}
