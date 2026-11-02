import type { PrismaClient } from '@ce/db';
import { notOcrWaiting } from '../analyse/ocr-wait.ts';
import { SCORE_WINDOW_DAYS } from '../signals/score.ts';
import { pauseSince } from '../sources/bse-budget.ts';
import { PrismaBseRequestStore } from '../sources/prisma-bse-request-store.ts';
import { linkOnlyReason } from '../stages/link-fetch.ts';
import type { SignalRow } from './build.ts';
import type { DigestFooter } from './digest-json.ts';

type Db = Pick<PrismaClient, 'signal' | 'document' | 'analysis' | 'jobRun' | 'stock' | 'metric' | 'llmSpendDaily' | 'bseRequest' | '$transaction'>;
const DAY = 86_400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const docLabel = (d: { docType: string; filedAt: Date; stock: { nseSymbol: string | null; bseCode: string | null } }) =>
  `${d.stock.nseSymbol ?? d.stock.bseCode} ${d.docType} filed ${ymd(d.filedAt)}`;

/**
 * B-16: the digest's inputs from Postgres. Signals of the last 7 days (spec §5 window); footer lists are complete (every
 * failed document, every needs_ocr document), counts are of the last 24 h before `now`.
 */
export async function loadDigestData(
  db: Db,
  o: { forDate: string; now: Date; capInr: number; skippedPrompts: string[]; staleDays: number; bseCaps?: { api: number; www: number } | null; log?: (line: string) => void },
): Promise<{ signals: SignalRow[]; footer: DigestFooter }> {
  const dayAgo = new Date(o.now.getTime() - DAY);
  const rows = await db.signal.findMany({
    where: { detectedAt: { gte: new Date(o.now.getTime() - SCORE_WINDOW_DAYS * DAY), lte: o.now }, dupOfId: null, retiredAt: null }, // D91: merged rows are not scored; D101: nor retired ones
    include: { stock: true, dups: { select: { evidence: true } } },
    orderBy: { id: 'asc' },
  });
  const docOf = (e: unknown) => ((e ?? {}) as { doc_id?: unknown }).doc_id ?? null;
  // D104: recency is weighed from the signal's document filing time; a signal without one falls back to detected_at
  const docIds = [...new Set(rows.map((s) => docOf(s.evidence)).filter((d): d is number => typeof d === 'number'))];
  const filedAt = new Map((await db.document.findMany({ where: { id: { in: docIds } }, select: { id: true, filedAt: true } })).map((d) => [d.id, d.filedAt]));
  const noFiled = rows.filter((s) => !filedAt.has(docOf(s.evidence) as number)).length;
  if (noFiled) (o.log ?? console.log)(`digest: ${noFiled} of ${rows.length} signal(s) have no document filed_at; recency uses detected_at (D104)`);
  const signals = rows.map((s): SignalRow => {
    const payload = (s.payload ?? {}) as Record<string, unknown>;
    const ev = (s.evidence ?? {}) as Record<string, unknown>; // evidence.model_quote is never read (D38)
    return {
      id: s.id,
      stock: { symbol: s.stock.nseSymbol ?? s.stock.bseCode ?? s.stock.isin, name: s.stock.name },
      ruleId: s.ruleId,
      kind: s.kind,
      severity: s.severity,
      text: typeof payload.text === 'string' ? payload.text : s.ruleId,
      link: typeof ev.url === 'string' ? ev.url : '',
      page: typeof ev.page === 'number' ? ev.page : null,
      quote: typeof ev.quote === 'string' ? ev.quote : null,
      detectedAt: s.detectedAt,
      filedAt: filedAt.get(docOf(s.evidence) as number) ?? null,
      ...((payload.soft_label === 'Outlook' || payload.soft_label === 'Mgmt comment') && { soft: payload.soft_label }), // D121
      ...(s.dups.length && { filings: new Set([s.evidence, ...s.dups.map((d) => d.evidence)].map(docOf)).size }),
    };
  });

  const docInclude = { stock: { select: { nseSymbol: true, bseCode: true } } } as const;
  // D72: a document whose page 1 names another company is listed with the failed ones (its qual signals were skipped)
  const failed = await db.document.findMany({ where: { OR: [{ status: 'failed' }, { error: { startsWith: 'stock_mismatch' } }] }, include: docInclude, orderBy: { id: 'asc' } });
  // B-07b: a RESULTS filing whose XBRL fetch failed is listed too (retried by the next run)
  const xbrlFailed = await db.document.findMany({ where: { xbrlStatus: 'failed' }, include: docInclude, orderBy: { id: 'asc' } });
  // B-11b: transcript link letters whose transcript is not stored (link only, or failed and retried next run)
  const letters = await db.document.findMany({ where: { linkStatus: { in: ['link_only', 'failed'] } }, include: docInclude, orderBy: { id: 'asc' } });
  const ocr = await db.document.findMany({ where: { extraction: { needsOcr: true } }, include: docInclude, orderBy: { id: 'asc' } });
  const discovered = await db.document.count({ where: { discoveredAt: { gte: dayAgo, lte: o.now } } });
  const analysed = (await db.analysis.findMany({ where: { createdAt: { gte: dayAgo, lte: o.now } }, distinct: ['documentId'], select: { documentId: true } })).length;
  const backlog = await db.document.count({ where: { status: 'extracted', extraction: { needsOcr: false }, ...notOcrWaiting(o.now), OR: [{ linkStatus: null }, { linkStatus: { not: 'fetched' } }] } });
  const jobs = await db.jobRun.findMany({ where: { ok: false, startedAt: { gte: dayAgo, lte: o.now } }, orderBy: { id: 'asc' } });
  const spend = await db.llmSpendDaily.findUnique({ where: { date: new Date(`${o.forDate}T00:00:00Z`) } });
  const bse = o.bseCaps ? await new PrismaBseRequestStore(db).usage(o.forDate) : null;

  const staleBefore = new Date(new Date(`${o.forDate}T00:00:00Z`).getTime() - o.staleDays * DAY);
  const staleStocks: DigestFooter['staleStocks'] = [];
  for (const s of await db.stock.findMany({ where: { active: true }, orderBy: { id: 'asc' } })) {
    const last = await db.metric.findFirst({ where: { stockId: s.id, method: 'xbrl' }, orderBy: { periodEnd: 'desc' }, select: { periodEnd: true } });
    if (!last || last.periodEnd < staleBefore) staleStocks.push({ symbol: s.nseSymbol ?? s.bseCode ?? s.isin, lastPeriodEnd: last ? ymd(last.periodEnd) : null });
  }

  return {
    signals,
    footer: {
      discovered,
      analysed,
      failed: [
        ...failed.map((d) => ({ label: docLabel(d), url: d.url, error: d.error ?? 'failed' })),
        ...xbrlFailed.map((d) => ({ label: `${docLabel(d)} (XBRL)`, url: d.url, error: `XBRL: ${d.xbrlError ?? 'failed'}` })),
      ],
      needsOcr: ocr.map((d) => ({ label: docLabel(d), url: d.url })),
      linkOnly: letters.map((d) => ({ label: docLabel(d), url: d.url, reason: linkOnlyReason(d.linkStatus, d.linkError) ?? 'link only' })),
      sourcesUnreachable: jobs.map((j) => `${j.stage}: ${j.error ?? 'failed'}`),
      spendInr: spend ? Number(spend.costInr) : 0,
      capInr: o.capInr,
      staleDays: o.staleDays,
      staleStocks,
      backlog,
      skippedPrompts: o.skippedPrompts,
      ...(bse && o.bseCaps && { bse: { date: o.forDate, api: bse.api, apiCap: o.bseCaps.api, www: bse.www, wwwCap: o.bseCaps.www, paused: bse.blockedAt !== null, ...(bse.blockedAt && { pausedSince: pauseSince(bse)! }) } }),
    },
  };
}
