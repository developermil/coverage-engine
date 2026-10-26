import { z } from 'zod';
import { clientOutputZod, type ClientPromptSpec, questionsText } from '../llm/client-prompt.ts';
import { LlmSchemaError, type LLMClient, type PromptSpec } from '../llm/types.ts';
import { verifyQuotes } from '../signals/qual.ts';
import type { DocType } from '../sources/types.ts';
import type { AnalyseDoc, AnalyseStageRepo } from '../stages/analyse.ts';
import { quarterEndBefore } from '../stages/xbrl-fetch.ts';
import { type AnalysisKey, type AnalysisRepo, docText } from './analyse.ts';

// B-27 (spec §8): the client layer. One call per (document, client prompt) for a tenant, after the core analysis; cached
// with scope = tenant id and layer client (D16), so the shared core cache is never touched and a tenant's answers never
// reach another tenant. The output is checked on read: every answer's quote goes through the D37/D38 matcher.

const Answer = z.object({ question_id: z.string(), addressed: z.boolean(), answer: z.string(), page: z.number().int(), quote: z.string() });
const Fact = z.object({ label: z.string(), value: z.string(), page: z.number().int(), quote: z.string() });
const Flag = z.object({ flag: z.string(), page: z.number().int(), quote: z.string() });
const ClientOutput = z.object({ checklist_answers: z.array(Answer).optional(), display_facts: z.array(Fact).optional(), client_flags: z.array(Flag).optional() });

export type AnswerStatus = 'answered' | 'not_addressed' | 'quote_failed';
export interface CheckedAnswer {
  questionId: string;
  question: string;
  status: AnswerStatus;
  answer: string | null; // null unless answered: the model's words for a failed quote never reach a card
  page: number | null;
  quote: string | null; // filing text (D37/D38)
  reason?: string; // why the quote failed
}
export interface CheckedFact {
  label: string;
  value: string; // as printed; display only, never a quant input (D5, D52)
  page: number;
  quote: string;
}
export interface ClientCheck {
  answers: CheckedAnswer[];
  facts: CheckedFact[];
  flags: { flag: string; page: number; quote: string }[];
  counts: { answered: number; notAddressed: number; quoteFailed: number };
  /** Display facts and client flags whose quote failed; they are left out. */
  droppedFacts: number;
}

const STAGE3 = /stage[\s-]*(?:3|iii)\b/i;
const REPORTED: Record<string, string> = { gross_stage3_pct: 'gnpa_pct_reported', net_stage3_pct: 'nnpa_pct_reported' };
/** D67 (1): a "Stage 3" fact whose quote does not say Stage 3 (it says GNPA / NNPA) is kept as the GNPA / NNPA reported. */
const asReported = <T extends { label: string; quote: string }>(f: T): T => (REPORTED[f.label] && !STAGE3.test(f.quote) ? { ...f, label: REPORTED[f.label]! } : f);

/** Every question gets one entry, in file order: answered (quote found), not addressed, or not addressed (quote failed). */
export function checkClientOutput(c: ClientPromptSpec, output: unknown, textByPage: string[]): ClientCheck {
  const o = ClientOutput.parse(output);
  const given = new Map<string, z.infer<typeof Answer>>();
  for (const a of o.checklist_answers ?? []) if (!given.has(a.question_id)) given.set(a.question_id, a);
  const answers = c.questions.map((q): CheckedAnswer => {
    const a = given.get(q.id);
    const none = { questionId: q.id, question: q.text, answer: null, page: null, quote: null };
    if (!a || !a.addressed) return { ...none, status: 'not_addressed' };
    const v = verifyQuotes([{ evidence_page: a.page, evidence_quote: a.quote }], textByPage);
    const k = v.kept[0];
    if (!k) return { ...none, status: 'quote_failed', reason: v.dropped[0]!.reason };
    return { questionId: q.id, question: q.text, status: 'answered', answer: a.answer.trim(), page: k.evidence_page, quote: k.evidence_quote };
  });
  const checked = <T extends { page: number; quote: string }>(items: T[]) =>
    items.flatMap((x) => verifyQuotes([{ evidence_page: x.page, evidence_quote: x.quote }], textByPage).kept.map((k) => ({ ...x, page: k.evidence_page, quote: k.evidence_quote })));
  const facts = checked(o.display_facts ?? []).map(asReported);
  const flags = checked(o.client_flags ?? []);
  const n = (s: AnswerStatus) => answers.filter((a) => a.status === s).length;
  return {
    answers,
    facts,
    flags,
    counts: { answered: n('answered'), notAddressed: n('not_addressed'), quoteFailed: n('quote_failed') },
    droppedFacts: (o.display_facts?.length ?? 0) - facts.length + (o.client_flags?.length ?? 0) - flags.length,
  };
}

/** What a client prompt receives (CLIENT_INPUTS): the document's first max_input_pages pages and the core output. */
export const clientInputs = (client: ClientPromptSpec, stock: { name: string; nseSymbol: string | null }, textByPage: string[], coreOutput: unknown) => ({
  stock: { name: stock.name, nse_symbol: stock.nseSymbol ?? '' },
  doc: { text: docText(textByPage.slice(0, client.prompt.maxInputPages)) },
  core: { output: coreOutput ?? 'not available' },
  questions: questionsText(client),
});

export type ClientOutcome =
  | { kind: 'cached'; output: unknown; calls: 0 }
  | { kind: 'new'; output: unknown; calls: number; costInr: number; model: string }
  | { kind: 'failed'; error: string; calls: number };

/** The client prompt on one document for one tenant. `coreOutput` is the extended core prompt's output (null if none). */
export async function analyseClient(opts: {
  llm: LLMClient;
  client: ClientPromptSpec;
  tenantId: string;
  repo: AnalysisRepo;
  doc: { id: number; sha256: string };
  stock: { name: string; nseSymbol: string | null };
  textByPage: string[];
  coreOutput: unknown;
  log?: (msg: string) => void;
}): Promise<ClientOutcome> {
  const { llm, client, repo, doc, log = console.error } = opts;
  const prompt = client.prompt;
  const schema = clientOutputZod(client);
  const key: AnalysisKey = { docSha256: doc.sha256, promptId: prompt.id, promptVersion: prompt.version, model: llm.modelFor(prompt.modelTier), scope: opts.tenantId };
  const hit = await repo.find(key);
  if (hit) {
    if (schema.safeParse(hit.output).success) return { kind: 'cached', output: hit.output, calls: 0 };
    log(`client: cached output for ${doc.sha256.slice(0, 12)} (${opts.tenantId}) no longer validates; re-running`);
  }
  const inputs = clientInputs(client, opts.stock, opts.textByPage, opts.coreOutput);
  try {
    const r = await llm.completeJson(prompt, inputs, schema);
    await repo.save({ ...key, model: r.model, layer: 'client', documentId: doc.id, output: r.data, tokensIn: r.inputTokens, tokensOut: r.outputTokens, costInr: r.costInr });
    return { kind: 'new', output: r.data, calls: r.calls, costInr: r.costInr, model: r.model };
  } catch (err) {
    if (err instanceof LlmSchemaError) return { kind: 'failed', error: err.message, calls: 2 };
    throw err;
  }
}

export interface Pickable {
  id: number;
  stockId: number;
  docType: DocType;
  filedAt: Date;
  pages?: number | null;
}
export const quarterKey = (d: Pickable) => `${d.stockId}|${quarterEndBefore(d.filedAt)}`;

/** D66: of one stock and quarter's docs, the first doc type of `prefer` that exists; then most pages, then the latest. */
export function pickSourceDoc<T extends Pickable>(group: T[], prefer: DocType[]): T | null {
  const type = prefer.find((t) => group.some((d) => d.docType === t));
  if (!type) return null;
  return group.filter((d) => d.docType === type).sort((a, b) => (b.pages ?? 0) - (a.pages ?? 0) || b.filedAt.getTime() - a.filedAt.getTime())[0]!;
}

/** D67 (2): the one document per stock and quarter a source_docs client prompt reads (activated path and digest). */
export function onePerQuarter<T extends Pickable>(docs: T[], prefer: DocType[]): T[] {
  const groups = new Map<string, T[]>();
  for (const d of docs) groups.set(quarterKey(d), [...(groups.get(quarterKey(d)) ?? []), d]);
  return [...groups.values()].flatMap((g) => pickSourceDoc(g, prefer) ?? []);
}

export interface ClientTenant {
  id: string;
  stockIds: number[];
  clients: ClientPromptSpec[];
}

/** A tenant's documents and, per client prompt, the ones it reads (direct and batch path). */
export async function clientReads(t: ClientTenant, repo: Pick<AnalyseStageRepo, 'listToAnalyse'>): Promise<{ docs: AnalyseDoc[]; reads: Map<ClientPromptSpec, Set<AnalyseDoc>> }> {
  const mine = new Set(t.stockIds);
  const docs = (await repo.listToAnalyse([...new Set(t.clients.flatMap((c) => c.prompt.appliesTo))])).filter((d) => mine.has(d.stockId));
  // D67 (2): a source_docs prompt reads one document per stock and quarter (a deck filed later replaces the results
  // PDF: one call on the deck, never a second section); a document without a filing date is not grouped.
  const reads = new Map(t.clients.map((c) => {
    const mineDocs = docs.filter((d) => c.prompt.appliesTo.includes(d.docType));
    if (!c.sourceDocs) return [c, new Set(mineDocs)] as const;
    const dated = mineDocs.flatMap((d) => (d.filedAt ? [{ ...d, filedAt: d.filedAt, pages: d.pageCount, doc: d }] : []));
    return [c, new Set([...mineDocs.filter((d) => !d.filedAt), ...onePerQuarter(dated, c.sourceDocs).map((x) => x.doc)])] as const;
  }));
  return { docs, reads };
}

/**
 * After the core pass: each tenant's client prompts on the documents of its stocks they apply to. The core output comes
 * from the core cache (the prompt the client extends, same model); budget and billing errors propagate like the core pass.
 */
export async function runClientAnalyse(opts: {
  tenants: ClientTenant[];
  cores: PromptSpec[];
  llm: LLMClient;
  repo: Pick<AnalyseStageRepo, 'listToAnalyse' | 'textByPage'>;
  analyses: AnalysisRepo;
  log?: (msg: string) => void;
}): Promise<{ byTenant: Record<string, { new: number; cached: number; failed: number }>; llmCalls: number; errors: string[] }> {
  const { llm, analyses, log = console.error } = opts;
  const byTenant: Record<string, { new: number; cached: number; failed: number }> = {};
  const errors: string[] = [];
  let llmCalls = 0;
  for (const t of opts.tenants) {
    const counts = (byTenant[t.id] = { new: 0, cached: 0, failed: 0 });
    if (!t.clients.length) continue;
    const { docs, reads } = await clientReads(t, opts.repo);
    for (const doc of docs) {
      for (const client of t.clients.filter((c) => reads.get(c)!.has(doc))) {
        const core = opts.cores.find((p) => p.id === client.extends);
        const coreRow = core ? await analyses.find({ docSha256: doc.sha256, promptId: core.id, promptVersion: core.version, model: llm.modelFor(core.modelTier), scope: 'core' }) : null;
        const r = await analyseClient({ llm, client, tenantId: t.id, repo: analyses, doc, stock: doc.stock, textByPage: await opts.repo.textByPage(doc), coreOutput: coreRow?.output ?? null, log });
        llmCalls += r.calls;
        if (r.kind === 'failed') {
          counts.failed++;
          errors.push(`${t.id} #${doc.id} ${client.id}@${client.version}: ${r.error}`);
        } else counts[r.kind]++;
      }
    }
  }
  return { byTenant, llmCalls, errors };
}
