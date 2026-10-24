const DAY = 86_400_000;
/** spec §5: signals older than this do not count. */
export const SCORE_WINDOW_DAYS = 7;

/** spec §5: 1.0 today → 0.5 at 7 days, linear; 0 outside the window (and for a signal from the future). */
export const recencyWeight = (ageDays: number) => (ageDays < 0 || ageDays > SCORE_WINDOW_DAYS ? 0 : 1 - ageDays / (2 * SCORE_WINDOW_DAYS));

/** spec §5 stock score = Σ severity × recency weight. */
export const stockScore = (signals: { severity: number; detectedAt: Date }[], now: Date) =>
  signals.reduce((sum, s) => sum + s.severity * recencyWeight((now.getTime() - s.detectedAt.getTime()) / DAY), 0);
