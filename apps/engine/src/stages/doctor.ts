import { recipientEnvKey, recipientsOf } from '../digest/recipients.ts';
import { istDate } from '../llm/spend.ts';
import { normaliseForMatch } from '../signals/qual.ts';
import { type BseDayUsage, pauseLine, pauseSince } from '../sources/bse-budget.ts';

/** The rows `ce doctor` reads (projections; all of them, which is fine at pilot scale). */
export interface DoctorData {
  documents: { id: number; docType: string; status: string; discoveredAt: Date; needsOcr: boolean; dupOfId?: number | null; linkStatus?: string | null; ocrWaiting?: boolean }[];
  analyses: { id: number; docSha256: string; promptId: string | null; promptVersion: number | null; model: string | null; scope: string }[];
  signals: { id: number; stockId: number; kind: string; severity: number; payload: unknown; evidence: unknown }[];
  metrics: { stockId: number; periodEnd: Date; method: string }[];
  spend: { date: string; costInr: number; capInr?: number | null }[]; // IST date; capInr: the cap in force that day
  digests: { forDate: string; sentEmailAt: Date | null }[];
}

export interface DoctorRepo {
  load(): Promise<DoctorData>;
  /** Extracted text per page of a document, or null when it has none. */
  textByPage(docId: number): Promise<string[] | null>;
}

export interface DoctorCheck {
  id: string;
  ok: boolean;
  problems: string[];
}

export interface DoctorReport {
  checks: DoctorCheck[];
  lines: string[];
  exitCode: number;
}

const DAY = 86_400_000;
const TERMINAL = new Set(['analysed', 'failed']);
const MAX_LISTED = 10;

/**
 * B-18 `ce doctor`: checks invariants I1–I7 (05-plan) on the stored rows and exits non-zero naming each one that fails. Also
 * prints which keys are set (never their values) and today's spend vs the cap. Source reachability is not checked here: doctor
 * sends no exchange request (only the app's jobs do, through PoliteClient).
 */
export async function runDoctor(opts: {
  repo: DoctorRepo;
  now: Date;
  caps: { budget_inr_daily: number; budget_inr_backfill: number };
  env?: Record<string, string | undefined>;
  /** Doc types some shipped prompt applies to (D48). When given, I1 counts only these; others are never analysed. */
  analysedDocTypes?: ReadonlySet<string>;
  /** D96: delivery.live and the synced tenants; with live=true every tenant with stocks needs a DIGEST_TO_* in .env. */
  delivery?: { live: boolean; from?: string; tenants: { id: string; stockCount: number }[] };
  /** D113: today's BSE budget row (null/absent = no budget); a pause is printed as INFO, never a FAIL. */
  bse?: BseDayUsage | null;
}): Promise<DoctorReport> {
  const { repo, now, caps, env = process.env, analysedDocTypes, delivery, bse } = opts;
  const d = await repo.load();
  const check = (id: string, problems: string[]): DoctorCheck => ({ id, ok: problems.length === 0, problems });

  // I1: every document reaches analysed or failed within 24 h. Not counted: OTHER (never fetched), needs_ocr (extracted and
  // listed in the footer, D22), a linked copy (dup_of_id set, B-19: fetch skips it), a link letter whose transcript was fetched (B-11b: analyse reads the transcript), a type no shipped prompt applies to (D48, e.g. CONCALL_AUDIO before B-22), an OCR'd filing older than 7 days (D112: its analysis waits). A backlog left by the budget (D39) older than 24 h is a violation, as it should be.
  const i1 = d.documents
    .filter((x) => !TERMINAL.has(x.status) && x.docType !== 'OTHER' && (!analysedDocTypes || analysedDocTypes.has(x.docType)) && !x.needsOcr && !x.ocrWaiting && x.dupOfId == null && x.linkStatus !== 'fetched' && x.discoveredAt.getTime() < now.getTime() - DAY)
    .map((x) => `document ${x.id} (${x.docType}) ${x.status} since ${x.discoveredAt.toISOString()}`);

  // I2: every analysis has prompt_id, prompt_version and model.
  const i2 = d.analyses.filter((a) => !a.promptId || a.promptVersion == null || !a.model).map((a) => `analysis ${a.id} lacks prompt_id/prompt_version/model`);

  // I3: a qual signal's quote is in the extracted text of its page (the stored quote is filing text, D37).
  const i3: string[] = [];
  for (const s of d.signals.filter((x) => x.kind === 'qual')) {
    const ev = (s.evidence ?? {}) as { doc_id?: number | null; page?: number | null; quote?: string | null };
    const pages = ev.doc_id != null ? await repo.textByPage(ev.doc_id) : null;
    const page = pages && ev.page ? pages[ev.page - 1] : undefined;
    if (!ev.quote || page === undefined || !normaliseForMatch(page).includes(normaliseForMatch(ev.quote))) {
      i3.push(`signal ${s.id} (${String((s.payload as { text?: string } | null)?.text ?? '').slice(0, 40)}): quote not found on doc ${ev.doc_id ?? '-'} p.${ev.page ?? '-'}`);
    }
  }

  // I4: spend per IST day ≤ the cap in force that day (recorded with the spend: a backfill day has budget_inr_backfill);
  // a day without a recorded cap (before 27 Oct) is held to the daily cap.
  const i4 = d.spend.flatMap((x) => {
    const cap = x.capInr ?? caps.budget_inr_daily;
    return x.costInr > cap ? [`${x.date}: ₹${x.costInr.toFixed(2)} > ₹${cap} (${x.capInr == null ? 'daily cap; no cap recorded' : 'cap recorded'})`] : [];
  });

  // I5: at most one digest per date.
  const perDate = new Map<string, number>();
  for (const g of d.digests) perDate.set(g.forDate, (perDate.get(g.forDate) ?? 0) + 1);
  const i5 = [...perDate].filter(([, n]) => n > 1).map(([date, n]) => `${date}: ${n} digests`);

  // I6: a quant signal stands on an XBRL/computed metric row of its stock and period (D5).
  const backed = new Set(d.metrics.filter((m) => m.method === 'xbrl' || m.method === 'computed').map((m) => `${m.stockId}|${m.periodEnd.toISOString().slice(0, 10)}`));
  const i6 = d.signals
    .filter((s) => s.kind === 'quant' && !backed.has(`${s.stockId}|${(s.payload as { periodEnd?: string } | null)?.periodEnd ?? ''}`))
    .map((s) => `signal ${s.id} (stock ${s.stockId}): no xbrl/computed metric at ${(s.payload as { periodEnd?: string } | null)?.periodEnd ?? '?'}`);

  // I7: one analysis per (doc bytes, prompt, version, model, scope) (D10/D21).
  const perKey = new Map<string, number>();
  for (const a of d.analyses) {
    const k = `${a.docSha256} ${a.promptId}@${a.promptVersion} ${a.model}${a.scope === 'core' ? '' : ` ${a.scope}`}`;
    perKey.set(k, (perKey.get(k) ?? 0) + 1);
  }
  const i7 = [...perKey].filter(([, n]) => n > 1).map(([k, n]) => `${k}: ${n} rows`);

  const checks = [check('I1', i1), check('I2', i2), check('I3', i3), check('I4', i4), check('I5', i5), check('I6', i6), check('I7', i7)];
  // D96: only "set" / "not set" is printed, never an address
  const withStocks = delivery?.tenants.filter((t) => t.stockCount > 0) ?? [];
  if (delivery) {
    checks.push(check('DELIVERY', delivery.live ? withStocks.filter((t) => !recipientsOf(t.id, env).length).map((t) => `live=true; ${recipientEnvKey(t.id)} not set`) : []));
  }
  const lines = checks.map((c) =>
    c.ok ? `${c.id} PASS` : `${c.id} FAIL (${c.problems.length}): ${c.problems.slice(0, MAX_LISTED).join('; ')}${c.problems.length > MAX_LISTED ? '; …' : ''}`,
  );
  const keys = ['ANTHROPIC_API_KEY', 'SMTP_USER', 'SMTP_PASS'].map((k) => `${k} ${env[k] ? 'set' : 'not set'}`);
  lines.push(`keys: ${keys.join('; ')}`);
  if (delivery) {
    const parts = [
      ...withStocks.map((t) => `${recipientEnvKey(t.id)} ${recipientsOf(t.id, env).length ? 'set' : 'not set'}`),
      ...delivery.tenants.filter((t) => t.stockCount === 0).map((t) => `${t.id} 0 stocks (nothing sent)`),
    ];
    const from = delivery.from === 'DELIVERY_LIVE' ? ' (DELIVERY_LIVE in .env)' : ''; // D108
    lines.push(`delivery: ${delivery.live ? 'live' : 'shadow (all to SMTP_USER)'}${from}; ${parts.join('; ')}`);
  }
  const today = istDate(now);
  if (bse) {
    const since = pauseSince(bse);
    lines.push(since ? `INFO BSE paused since ${since}; ${pauseLine(bse)}` : `INFO BSE not paused (${bse.date} IST: api ${bse.api}, www ${bse.www})`);
  }
  lines.push(`budget: ${today} IST spend ₹${(d.spend.find((x) => x.date === today)?.costInr ?? 0).toFixed(2)} of ₹${caps.budget_inr_daily}`);
  return { checks, lines, exitCode: checks.every((c) => c.ok) ? 0 : 1 };
}

/** In-memory DoctorRepo for tests. */
export class MemoryDoctorRepo implements DoctorRepo {
  private readonly data: DoctorData;
  private readonly pages: Map<number, string[]>;

  constructor(data: DoctorData, pages: Map<number, string[]> = new Map()) {
    this.data = data;
    this.pages = pages;
  }
  async load(): Promise<DoctorData> {
    return this.data;
  }
  async textByPage(docId: number): Promise<string[] | null> {
    return this.pages.get(docId) ?? null;
  }
}
