const DAY = 86_400_000;

/**
 * D112: an OCR'd document is analysed only while its filing is at most this many days old: an older one cannot reach a
 * card under D104, so its analysis waits (no spend). Analyse, the checklist, the digest backlog and doctor I1 all use this.
 */
export const OCR_ANALYSE_DAYS = 7;

const cutoff = (now: Date) => new Date(now.getTime() - OCR_ANALYSE_DAYS * DAY);

/** Prisma `document` where-fragment: leaves out OCR'd documents filed more than 7 days before `now`. */
export const notOcrWaiting = (now: Date) => ({ NOT: { extraction: { ocrUsed: true }, filedAt: { lt: cutoff(now) } } });

export const ocrWaiting = (d: { ocrUsed: boolean; filedAt: Date }, now: Date) => d.ocrUsed && d.filedAt < cutoff(now);
