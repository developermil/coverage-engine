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
  /** The extracted text's blob (null/absent before extraction); the same text under other bytes is one filing (D91). */
  textRef?: string | null;
  /** B-11b: on a source 'link' document, the link letter that printed its URL; that letter is never its canonical copy. */
  linkOfId?: number | null;
}

export interface DedupeRepo extends JobLog {
  /** Every document (any status); OTHER and failed ones are left unlinked by the stage. */
  listForDedupe(): Promise<DedupeDoc[]>;
  setDupOf(changes: { id: number; dupOfId: number | null }[]): Promise<void>;
}

export type LinkReason = 'sha256' | 'near' | 'text';

const DAY_MS = 86_400_000;
const RIVAL_MS = 3_600_000; // D34: candidates within 1 h of the kept copy compete for its near link
const PREFERENCE = ['bse', 'nse']; // the copy kept for analysis: BSE, else NSE (B-19)
const rank = (source: string) => (PREFERENCE.includes(source) ? PREFERENCE.indexOf(source) : PREFERENCE.length);
const ANALYSABLE: DocStatus[] = ['fetched', 'extracted', 'analysed'];

/**
 * B-19/F8: one group per filing. Documents are visited in preference order (BSE first, then by filing time); each one is
 * linked to an earlier kept copy with the same sha256 (any source, D21), else to the nearest kept copy on another exchange
 * with the same stock and doc type filed within `windowMs` (a near-dup: NSE and BSE serve different bytes of one filing).
 * Two filings on the same exchange are never near-dups. OTHER and failed documents are not grouped.
 * D34: a near link stands only when no better candidate exists: another document on the same exchange (same stock and
 * type) with the kept copy's exact bytes, or filed within 1 h of it and nearer in time. Otherwise both are analysed.
 * D91: a document whose extracted text is the same as a kept copy's (same stock and type, any source) is linked to it
 * (reason text): a company that refiles a transcript under new PDF bytes is one filing, analysed once.
 * D105: a transcript fetched from a link letter (source 'link') takes no near link (its letter, or another exchange's copy
 * of the letter, is not the same document) and is never linked to its own letter; same bytes or text as another fetched
 * transcript still make it one filing.
 */
export function linkDuplicates(docs: DedupeDoc[], windowMs = DAY_MS): Map<number, { canonical: number; reason: LinkReason }> {
  const live = docs
    .filter((d) => d.docType !== 'OTHER' && d.status !== 'failed')
    .sort((a, b) => rank(a.source) - rank(b.source) || a.filedAt.getTime() - b.filedAt.getTime() || a.id - b.id);
  const links = new Map<number, { canonical: number; reason: LinkReason }>();
  const bySha = new Map<string, number>(); // sha256 → kept copy
  const kept = new Map<string, DedupeDoc[]>(); // stock|type → kept copies
  const byText = new Map<string, number>(); // stock|type|text_ref → kept copy
  for (const d of live) {
    const same = d.sha256 ? bySha.get(d.sha256) : undefined;
    if (same !== undefined && same !== d.linkOfId) {
      links.set(d.id, { canonical: same, reason: 'sha256' });
      continue;
    }
    const key = `${d.stockId}|${d.docType}`;
    const sameText = d.textRef ? byText.get(`${key}|${d.textRef}`) : undefined;
    if (sameText !== undefined && sameText !== d.linkOfId) {
      links.set(d.id, { canonical: sameText, reason: 'text' });
      if (d.sha256) bySha.set(d.sha256, sameText);
      continue;
    }
    let best: DedupeDoc | undefined;
    for (const k of d.source === 'link' ? [] : (kept.get(key) ?? [])) {
      const dt = Math.abs(k.filedAt.getTime() - d.filedAt.getTime());
      if (k.source !== d.source && dt <= windowMs && (!best || dt < Math.abs(best.filedAt.getTime() - d.filedAt.getTime()))) best = k;
    }
    if (best && !betterRival(d, best, live)) {
      links.set(d.id, { canonical: best.id, reason: 'near' });
      if (d.sha256) bySha.set(d.sha256, best.id);
      continue;
    }
    (kept.get(key) ?? kept.set(key, []).get(key)!).push(d);
    if (d.sha256) bySha.set(d.sha256, d.id);
    if (d.textRef) byText.set(`${key}|${d.textRef}`, d.id);
  }
  return links;
}

/** D34: whether another copy on d's exchange matches `kept` better than d does (same bytes, or nearer within 1 h). */
function betterRival(d: DedupeDoc, kept: DedupeDoc, docs: DedupeDoc[]): boolean {
  const dt = Math.abs(d.filedAt.getTime() - kept.filedAt.getTime());
  return docs.some((x) => {
    if (x.id === d.id || x.status === 'failed' || x.source !== d.source || x.stockId !== d.stockId || x.docType !== d.docType) return false;
    if (kept.sha256 && x.sha256 === kept.sha256) return d.sha256 !== kept.sha256;
    const xt = Math.abs(x.filedAt.getTime() - kept.filedAt.getTime());
    return xt <= RIVAL_MS && xt < dt;
  });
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
 * Pairs of analyses (of one prompt) that analysed the same filing twice: the same bytes, or near-dups on two exchanges
 * that have no better candidate (D34). Checked from the documents themselves, independent of the stored links.
 */
export function duplicateAnalyses(docs: DedupeDoc[], analyses: { documentId: number; docSha256: string }[], windowMs = DAY_MS): { a: number; b: number; reason: LinkReason }[] {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const out: { a: number; b: number; reason: LinkReason }[] = [];
  for (const [i, x] of analyses.entries()) {
    for (const y of analyses.slice(i + 1)) {
      const a = byId.get(x.documentId);
      const b = byId.get(y.documentId);
      if (x.docSha256 === y.docSha256) out.push({ a: x.documentId, b: y.documentId, reason: 'sha256' });
      else if (a && b && a.textRef && a.textRef === b.textRef && a.stockId === b.stockId && a.docType === b.docType) out.push({ a: a.id, b: b.id, reason: 'text' });
      else if (
        a && b && a.source !== b.source && a.source !== 'link' && b.source !== 'link' && a.stockId === b.stockId && a.docType === b.docType &&
        Math.abs(a.filedAt.getTime() - b.filedAt.getTime()) <= windowMs && !betterRival(a, b, docs) && !betterRival(b, a, docs)
      ) {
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
  byText: number;
  cleared: number;
}

/** Stores the links of linkDuplicates; nOut = rows whose dup_of_id changed. Idempotent. */
export async function runDedupe(opts: { repo: DedupeRepo; windowMs?: number }): Promise<DedupeReport> {
  const { repo } = opts;
  const jobRunId = await repo.startJob('dedupe');
  let result: JobRunResult;
  let report = { linked: 0, bySha: 0, near: 0, byText: 0, cleared: 0 };
  try {
    const docs = await repo.listForDedupe();
    const links = linkDuplicates(docs, opts.windowMs);
    const changes = docs.flatMap((d) => {
      const want = links.get(d.id)?.canonical ?? null;
      return want === d.dupOfId ? [] : [{ id: d.id, dupOfId: want }];
    });
    await repo.setDupOf(changes);
    const reasons = [...links.values()].map((l) => l.reason);
    report = { linked: links.size, bySha: reasons.filter((r) => r === 'sha256').length, near: reasons.filter((r) => r === 'near').length, byText: reasons.filter((r) => r === 'text').length, cleared: changes.filter((c) => c.dupOfId === null).length };
    result = { ok: true, nIn: docs.length, nOut: changes.length, error: null };
  } catch (err) {
    result = { ok: false, nIn: 0, nOut: 0, error: err instanceof Error ? err.message : String(err) };
  }
  await repo.finishJob(jobRunId, result);
  return { jobRunId, ...result, ...report };
}
