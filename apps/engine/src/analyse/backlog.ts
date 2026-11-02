import type { PrismaClient } from '@ce/db';
import type { DocType } from '../sources/types.ts';
import { notOcrWaiting } from './ocr-wait.ts';

/**
 * D122 (1): the documents analyse reads, as one Prisma where (listToAnalyse) and one count (the backlog in the run log
 * and the digest footer): a stored text layer (needs_ocr false, D112 waiting rule), a type a core prompt applies to, not
 * a linked copy (dup_of_id, D91), not a link letter whose transcript was fetched (B-11b).
 */
export const analysableWhere = (docTypes: DocType[], now: Date, statuses: ('extracted' | 'analysed')[] = ['extracted', 'analysed']) => ({
  status: { in: statuses }, sha256: { not: null }, docType: { in: docTypes }, extraction: { needsOcr: false }, dupOfId: null, ...notOcrWaiting(now),
  OR: [{ linkStatus: null }, { linkStatus: { not: 'fetched' as const } }],
});

/** F4 / D122 (1): analysable documents still `extracted` (not analysed yet): what the next analyse run would start on. */
export const countBacklog = (db: Pick<PrismaClient, 'document'>, docTypes: DocType[], now: Date) =>
  db.document.count({ where: analysableWhere(docTypes, now, ['extracted']) });
