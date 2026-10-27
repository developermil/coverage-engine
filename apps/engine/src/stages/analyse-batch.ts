import type Anthropic from '@anthropic-ai/sdk';
import type { z } from 'zod';
import { analysisSchema, type AnalysisKey, type AnalysisRepo, coreInputs } from '../analyse/analyse.ts';
import { clientInputs, clientReads, type ClientTenant } from '../analyse/client.ts';
import type { LlmSettings } from '../config/settings.ts';
import { parseAnswer, requestBytes } from '../llm/anthropic.ts';
import { type BatchApi, batchParams, type BatchRequest } from '../llm/batch.ts';
import { clientOutputZod } from '../llm/client-prompt.ts';
import { render } from '../llm/prompt.ts';
import { costInr, istDate, type SpendRepo, worstCaseInr } from '../llm/spend.ts';
import { LlmFatalError, type PromptSpec } from '../llm/types.ts';
import { type AnalyseStageRepo, byPriority } from './analyse.ts';

// D81: `ce run analyse --backfill --batch` / `--collect`. The same calls a direct run would make (same prompts, inputs,
// params and cache keys), sent as one Message Batch at the batch price; results go through the same zod validation and
// the same analysis store. No repair retry inside a batch: an invalid answer, an errored, expired or canceled item stays
// pending (not cached) and is sent again by the next run. Quotes are matched where they always are: the signals stage
// (core) and checkClientOutput (client), on read.

/** One submitted request: the analysis it will become, and what D39 reserved for it. */
export interface BatchItem extends AnalysisKey {
  customId: string;
  documentId: number;
  layer: 'core' | 'client';
  reserveInr: number;
}

export interface OpenBatch {
  id: string;
  submittedAt: Date;
  reserveInr: number;
  items: BatchItem[];
}

export type ItemOutcome = { status: 'stored' } | { status: 'failed'; error: string };

/** The batch ids and their items (llm_batch, llm_batch_item). */
export interface BatchRepo {
  /** Batches submitted and not collected yet. */
  open(): Promise<OpenBatch[]>;
  save(b: OpenBatch): Promise<void>;
  /** Marks the batch collected and each item stored or failed. */
  close(id: string, outcomes: Map<string, ItemOutcome>): Promise<void>;
}

export class MemoryBatchRepo implements BatchRepo {
  readonly batches: (OpenBatch & { collected: boolean; outcomes?: Map<string, ItemOutcome> })[] = [];

  async open() {
    return this.batches.filter((b) => !b.collected).map(({ id, submittedAt, reserveInr, items }) => ({ id, submittedAt, reserveInr, items }));
  }
  async save(b: OpenBatch) {
    this.batches.push({ ...b, collected: false });
  }
  async close(id: string, outcomes: Map<string, ItemOutcome>) {
    Object.assign(this.batches.find((b) => b.id === id)!, { collected: true, outcomes });
  }
}

const keyOf = (k: AnalysisKey) => `${k.docSha256}|${k.promptId}@${k.promptVersion}|${k.model}|${k.scope}`;
const FATAL_ITEM = new Set(['billing_error', 'authentication_error', 'permission_error']);

interface Opts {
  prompts: PromptSpec[];
  tenants?: ClientTenant[];
  /** `budget_inr_daily` is the cap of this run (the CLI puts budgetFor(settings, backfill) there, as for a direct run). */
  settings: LlmSettings;
  api: BatchApi;
  batches: BatchRepo;
  repo: AnalyseStageRepo;
  analyses: AnalysisRepo;
  spend: SpendRepo;
  now?: () => Date;
  log?: (m: string) => void;
  /** Only these document ids (core and client); the live 3-document proof. */
  ids?: number[];
  /** `--batch --dry-run`: the calls and their worst case, nothing sent, stored or reserved. */
  dryRun?: boolean;
}

export interface SubmitReport {
  batchId: string | null;
  submitted: number;
  cached: number;
  /** Already in a batch that is not collected yet: not sent again. */
  open: number;
  /** Client calls whose core output (one of their inputs) is not cached yet: sent by a later run. */
  waitingForCore: number;
  /** Left out by the cap (D39), highest priority first in. */
  backlog: number;
  /** D39 reservation of the submitted calls at the batch price, and what the same calls would reserve sent directly. */
  reserveInr: number;
  reserveStandardInr: number;
}

const modelOf = (s: LlmSettings, p: PromptSpec) => s.models[p.modelTier];

/** Every call a direct `run analyse` would make now, in its order (F4 priority, core first, then each tenant's client layer). */
async function pendingCalls(o: Opts, openKeys: Set<string>) {
  const { settings, repo, analyses } = o;
  const calls: { item: Omit<BatchItem, 'customId' | 'reserveInr'>; prompt: PromptSpec; messages: Anthropic.Beta.BetaMessageParam[] }[] = [];
  const seen = new Set<string>(); // D21: rows sharing bytes share one call
  let cached = 0;
  let open = 0;
  let waitingForCore = 0;
  const pending = async (key: AnalysisKey, schema: z.ZodType) => {
    const k = keyOf(key);
    if (seen.has(k)) return false;
    seen.add(k);
    const hit = await analyses.find(key);
    if (hit && schema.safeParse(hit.output).success) return cached++, false;
    if (openKeys.has(k)) return open++, false;
    return true;
  };
  const only = <T extends { id: number }>(ds: T[]) => (o.ids ? ds.filter((d) => o.ids!.includes(d.id)) : ds);
  const docs = only(byPriority(await repo.listToAnalyse([...new Set(o.prompts.flatMap((p) => p.appliesTo))])));
  for (const doc of docs) {
    for (const prompt of o.prompts.filter((p) => p.appliesTo.includes(doc.docType))) {
      const key: AnalysisKey = { docSha256: doc.sha256, promptId: prompt.id, promptVersion: prompt.version, model: modelOf(settings, prompt), scope: 'core' };
      if (!(await pending(key, analysisSchema(prompt)))) continue;
      const inputs = coreInputs(prompt, doc.stock, await repo.textByPage(doc), await repo.prevMetrics(doc));
      calls.push({ item: { ...key, documentId: doc.id, layer: 'core' }, prompt, messages: [{ role: 'user', content: render(prompt.user, inputs) }] });
    }
  }
  for (const t of o.tenants ?? []) {
    if (!t.clients.length) continue;
    const { docs: mine, reads } = await clientReads(t, repo);
    for (const doc of only(mine)) {
      for (const client of t.clients.filter((c) => reads.get(c)!.has(doc))) {
        const prompt = client.prompt;
        const key: AnalysisKey = { docSha256: doc.sha256, promptId: prompt.id, promptVersion: prompt.version, model: modelOf(settings, prompt), scope: t.id };
        if (!(await pending(key, clientOutputZod(client)))) continue;
        const core = o.prompts.find((p) => p.id === client.extends);
        const coreRow = core ? await analyses.find({ docSha256: doc.sha256, promptId: core.id, promptVersion: core.version, model: modelOf(settings, core), scope: 'core' }) : null;
        // D86: wait only for a core output that will exist; a core prompt that never reads this document type (results
        // checklist on the quarter's deck, D66/D67) gives no core output, and the direct path then sends the call with none
        if (core && !coreRow && core.appliesTo.includes(doc.docType)) {
          waitingForCore++;
          seen.delete(keyOf(key));
          continue;
        }
        const inputs = clientInputs(client, doc.stock, await repo.textByPage(doc), coreRow?.output ?? null);
        calls.push({ item: { ...key, documentId: doc.id, layer: 'client' }, prompt, messages: [{ role: 'user', content: render(prompt.user, inputs) }] });
      }
    }
  }
  return { calls, cached, open, waitingForCore };
}

/**
 * D81 `--batch`: every pending call in one Message Batch; the batch id and its items are stored, then the run exits.
 * D39: each call reserves its worst case at the batch price; today's spend plus the reservations of batches not collected
 * yet plus this batch stay within the cap, the rest is backlog (next run). Nothing is spent until `--collect`.
 */
export async function submitBatch(o: Opts): Promise<SubmitReport> {
  const { settings, now = () => new Date(), log = console.error } = o;
  const jobRunId = o.dryRun ? 0 : await o.repo.startJob('analyse_batch');
  try {
    const openBatches = await o.batches.open();
    const openKeys = new Set(openBatches.flatMap((b) => b.items.map(keyOf)));
    const { calls, cached, open, waitingForCore } = await pendingCalls(o, openKeys);
    const cap = settings.budget_inr_daily;
    let used = (await o.spend.spentInr(istDate(now()))) + openBatches.reduce((s, b) => s + b.reserveInr, 0);
    const requests: BatchRequest[] = [];
    const items: BatchItem[] = [];
    let reserveStandardInr = 0;
    for (const c of calls) {
      const params = batchParams(settings, c.item.model, c.prompt, c.messages); // D85: no `fallbacks`; a refusal stays pending
      const bytes = requestBytes(c.prompt, c.messages);
      const reserve = worstCaseInr(settings, c.item.model, bytes, params.max_tokens, { batch: true });
      if (used + reserve > cap) break; // F4: the rest waits, highest priority first
      used += reserve;
      reserveStandardInr += worstCaseInr(settings, c.item.model, bytes, params.max_tokens);
      const customId = `r${items.length}`;
      requests.push({ customId, params });
      items.push({ ...c.item, customId, reserveInr: reserve });
    }
    const backlog = calls.length - items.length;
    if (backlog) log(`batch: cap ₹${cap}: ${backlog} call(s) left for the next run (spend + open reservations ₹${used.toFixed(2)})`);
    const reserveInr = items.reduce((s, i) => s + i.reserveInr, 0);
    let batchId: string | null = null;
    if (o.dryRun) return { batchId, submitted: items.length, cached, open, waitingForCore, backlog, reserveInr, reserveStandardInr };
    if (items.length) {
      batchId = (await o.api.create(requests)).id;
      await o.batches.save({ id: batchId, submittedAt: now(), reserveInr, items });
    }
    await o.repo.finishJob(jobRunId, { ok: true, nIn: calls.length, nOut: items.length, error: null });
    return { batchId, submitted: items.length, cached, open, waitingForCore, backlog, reserveInr, reserveStandardInr };
  } catch (err) {
    if (!o.dryRun) await o.repo.finishJob(jobRunId, { ok: false, nIn: 0, nOut: 0, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

export interface CollectReport {
  collected: number;
  inProgress: number;
  stored: number;
  failed: number;
  errors: string[];
  costInr: number;
}

/**
 * D81 `--collect`: each open batch that has ended is read once. A succeeded item is priced at the batch price (spend),
 * zod-validated like a direct answer and stored under the same key; anything else stays pending. A document whose core
 * prompts are all stored is marked analysed. A billing/auth error on an item: the rest is stored, then the run stops.
 */
export async function collectBatch(o: Opts): Promise<CollectReport> {
  const { settings, now = () => new Date(), log = console.error } = o;
  const jobRunId = await o.repo.startJob('analyse_collect');
  const specs = new Map<string, { prompt: PromptSpec; schema: z.ZodType }>();
  for (const p of o.prompts) specs.set(`core|${p.id}@${p.version}`, { prompt: p, schema: analysisSchema(p) });
  for (const t of o.tenants ?? []) for (const c of t.clients) specs.set(`${t.id}|${c.prompt.id}@${c.prompt.version}`, { prompt: c.prompt, schema: clientOutputZod(c) });
  const r: CollectReport = { collected: 0, inProgress: 0, stored: 0, failed: 0, errors: [], costInr: 0 };
  const touched = new Set<string>();
  let fatal: string | null = null;
  try {
    for (const b of await o.batches.open()) {
      const status = await o.api.poll(b.id);
      if (status !== 'ended') {
        r.inProgress++;
        log(`batch ${b.id}: ${status} (${b.items.length} requests, submitted ${b.submittedAt.toISOString()}); collect again later`);
        continue;
      }
      const byId = new Map(b.items.map((i) => [i.customId, i]));
      const outcomes = new Map<string, ItemOutcome>();
      const fail = (i: BatchItem, error: string) => {
        outcomes.set(i.customId, { status: 'failed', error });
        r.failed++;
        r.errors.push(`${b.id} ${i.customId} ${i.promptId}@${i.promptVersion} #${i.documentId}: ${error}`);
      };
      for await (const { customId, result } of o.api.results(b.id)) {
        const item = byId.get(customId);
        if (!item || outcomes.has(customId)) continue;
        if (result.type !== 'succeeded') {
          if (result.type === 'errored' && FATAL_ITEM.has(result.error.type)) fatal ??= `Anthropic batch ${b.id}: ${result.error.type}: ${result.error.message}`;
          fail(item, result.type === 'errored' ? `errored: ${result.error.type} ${result.error.message}` : result.type);
          continue;
        }
        const msg = result.message;
        const { inr } = costInr(settings, msg.model, msg.usage.input_tokens, msg.usage.output_tokens, { batch: true });
        await o.spend.addInr(istDate(now()), inr, settings.budget_inr_daily);
        r.costInr += inr;
        const spec = specs.get(`${item.scope === 'core' ? 'core' : item.scope}|${item.promptId}@${item.promptVersion}`);
        if (!spec) {
          fail(item, 'prompt no longer in the registry');
          continue;
        }
        const a = parseAnswer(spec.prompt, msg, spec.schema);
        if (!a.ok) {
          fail(item, `invalid answer (no repair in a batch): ${a.error.slice(0, 300)}`);
          continue;
        }
        if (msg.model !== item.model) log(`batch: doc ${item.documentId}: ${item.model} requested, ${msg.model} answered; stored under ${msg.model}`);
        const { docSha256, promptId, promptVersion, scope, layer, documentId } = item;
        await o.analyses.save({ docSha256, promptId, promptVersion, scope, model: msg.model, layer, documentId, output: a.data, tokensIn: msg.usage.input_tokens, tokensOut: msg.usage.output_tokens, costInr: inr });
        outcomes.set(customId, { status: 'stored' });
        r.stored++;
        if (layer === 'core') touched.add(item.docSha256);
      }
      for (const i of b.items) if (!outcomes.has(i.customId)) fail(i, 'no result line');
      await o.batches.close(b.id, outcomes);
      r.collected++;
    }
    // a document is analysed once every core prompt of its type is stored (D21: all rows with its bytes)
    const docs = (await o.repo.listToAnalyse([...new Set(o.prompts.flatMap((p) => p.appliesTo))])).filter((d) => touched.has(d.sha256));
    for (const sha of new Set(docs.map((d) => d.sha256))) {
      const doc = docs.find((d) => d.sha256 === sha)!;
      const all = await Promise.all(o.prompts.filter((p) => p.appliesTo.includes(doc.docType)).map((p) => o.analyses.find({ docSha256: sha, promptId: p.id, promptVersion: p.version, model: modelOf(settings, p), scope: 'core' })));
      if (all.every((x) => x)) await o.repo.markAnalysed(sha);
    }
  } catch (err) {
    await o.repo.finishJob(jobRunId, { ok: false, nIn: r.stored + r.failed, nOut: r.stored, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
  await o.repo.finishJob(jobRunId, { ok: !fatal && r.failed === 0, nIn: r.stored + r.failed, nOut: r.stored, error: fatal ?? (r.failed ? `${r.failed} item(s) pending again: ${r.errors.join('; ')}` : null) });
  if (fatal) throw new LlmFatalError(fatal); // STOPPED, one line; nothing is resubmitted
  return r;
}
