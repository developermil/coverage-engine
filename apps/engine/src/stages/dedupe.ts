import type { DocStatus, DocType } from '../sources/types.ts';
import type { JobLog, JobRunResult, StageReport } from './job-log.ts';

export interface DedupeDoc {
  id: number;
  stockId: number;
  source: string;
  docType: DocType;
  filedAt: Date;
  sha256: string | null;
  status: DocStatus;
  dupOfId: number | null;
}

export interface DedupeRepo extends JobLog {
  /** Every document (any status); OTHER and failed ones are left unlinked by the stage. */
  listForDedupe(): Promise<DedupeDoc[]>;
  setDupOf(changes: { id: number; dupOfId: number | null }[]): Promise<void>;
}

export type LinkReason = 'sha256' | 'near';

const DAY_MS = 86_400_000;
const PREFERENCE = ['bse', 'nse']; // the copy kept for analysis: BSE, else NSE (B-19)
const rank = (source: string) => (PREFERENCE.includes(source) ? PREFERENCE.indexOf(source) : PREFERENCE.length);
const ANALYSABLE: DocStatus[] = ['fetched', 'extracted', 'analysed'];

/**
 * B-19/F8: one group per filing. Documents are visited in preference order (BSE first, then by filing time); each one is
 * linked to an earlier kept copy with the same sha256 (any source, D21), else to the nearest kept copy on another exchange
 * with the same stock and doc type filed within `windowMs` (a near-dup: NSE and BSE serve different bytes of one filing).
 * Two filings on the same exchange are never near-dups. OTHER and failed documents are not grouped.
 */
export function linkDuplicates(docs: DedupeDoc[], windowMs = DAY_MS): Map<number, { canonical: number; reason: LinkReason }> {
  const live = docs
    .filter((d) => d.docType !== 'OTHER' && d.status !== 'failed')
    .sort((a, b) => rank(a.source) - rank(b.source) || a.filedAt.getTime() - b.filedAt.getTime() || a.id - b.id);
  const links = new Map<number, { canonical: number; reason: LinkReason }>();
  const bySha = new Map<string, number>(); // sha256 → kept copy
  const kept = new Map<string, DedupeDoc[]>(); // stock|type → kept copies
  for (const d of live) {
    const same = d.sha256 ? bySha.get(d.sha256) : undefined;
    if (same !== undefined) {
      links.set(d.id, { canonical: same, reason: 'sha256' });
      continue;
    }
    const key = `${d.stockId}|${d.docType}`;
    let best: DedupeDoc | undefined;
    for (const k of kept.get(key) ?? []) {
      const dt = Math.abs(k.filedAt.getTime() - d.filedAt.getTime());
      if (k.source !== d.source && dt <= windowMs && (!best || dt < Math.abs(best.filedAt.getTime() - d.filedAt.getTime()))) best = k;
    }
    if (best) {
      links.set(d.id, { canonical: best.id, reason: 'near' });
      if (d.sha256) bySha.set(d.sha256, best.id);
      continue;
    }
    (kept.get(key) ?? kept.set(key, []).get(key)!).push(d);
    if (d.sha256) bySha.set(d.sha256, d.id);
  }
  return links;
}

/** The documents to analyse: fetched, not linked to another copy, one per sha256 (the analysis cache key, D21). */
export function toAnalyse(docs: DedupeDoc[]): DedupeDoc[] {
  const seen = new Set<string>();
  return docs
    .filter((d) => d.docType !== 'OTHER' && d.dupOfId === null && d.sha256 !== null && ANALYSABLE.includes(d.status))
    .sort((a, b) => a.id - b.id)
    .filter((d) => !seen.has(d.sha256!) && seen.add(d.sha256!));
}

/**
 * Pairs of analyses (of one prompt) that analysed the same filing twice: the same bytes, or near-dups on two exchanges.
 * Checked from the documents themselves, independent of the stored links.
 */
export function duplicateAnalyses(docs: DedupeDoc[], analyses: { documentId: number; docSha256: string }[], windowMs = DAY_MS): { a: number; b: number; reason: LinkReason }[] {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const out: { a: number; b: number; reason: LinkReason }[] = [];
  for (const [i, x] of analyses.entries()) {
    for (const y of analyses.slice(i + 1)) {
      const a = byId.get(x.documentId);
      const b = byId.get(y.documentId);
      if (x.docSha256 === y.docSha256) out.push({ a: x.documentId, b: y.documentId, reason: 'sha256' });
      else if (a && b && a.source !== b.source && a.stockId === b.stockId && a.docType === b.docType && Math.abs(a.filedAt.getTime() - b.filedAt.getTime()) <= windowMs) {
        out.push({ a: a.id, b: b.id, reason: 'near' });
      }
    }
  }
  return out;
}

export interface DedupeReport extends StageReport {
  linked: number;
  bySha: number;
  near: number;
  cleared: number;
}

/** Stores the links of linkDuplicates; nOut = rows whose dup_of_id changed. Idempotent. */
export async function runDedupe(opts: { repo: DedupeRepo; windowMs?: number }): Promise<DedupeReport> {
  const { repo } = opts;
  const jobRunId = await repo.startJob('dedupe');
  let result: JobRunResult;
  let report = { linked: 0, bySha: 0, near: 0, cleared: 0 };
  try {
    const docs = await repo.listForDedupe();
    const links = linkDuplicates(docs, opts.windowMs);
    const changes = docs.flatMap((d) => {
      const want = links.get(d.id)?.canonical ?? null;
      return want === d.dupOfId ? [] : [{ id: d.id, dupOfId: want }];
    });
    await repo.setDupOf(changes);
    const reasons = [...links.values()].map((l) => l.reason);
    report = { linked: links.size, bySha: reasons.filter((r) => r === 'sha256').length, near: reasons.filter((r) => r === 'near').length, cleared: changes.filter((c) => c.dupOfId === null).length };
    result = { ok: true, nIn: docs.length, nOut: changes.length, error: null };
  } catch (err) {
    result = { ok: false, nIn: 0, nOut: 0, error: err instanceof Error ? err.message : String(err) };
  }
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, ...report };
}
