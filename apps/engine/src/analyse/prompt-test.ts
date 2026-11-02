import type { LlmSettings } from '../config/settings.ts';
import type { ClientCardSection } from '../digest/digest-json.ts';
import type { ClientPromptSpec } from '../llm/client-prompt.ts';
import { render } from '../llm/prompt.ts';
import { figuresFromInrGst, fmtFigures, worstCaseInr } from '../llm/spend.ts';
import type { LLMClient, PromptSpec } from '../llm/types.ts';
import type { DocType } from '../sources/types.ts';
import type { AnalysisRepo } from './analyse.ts';
import { analyseClient, checkClientOutput, clientInputs, pickSourceDoc, quarterKey } from './client.ts';
import { checklistFigures } from './client-report.ts';
import { pagesAnalysed } from '../digest/labels.ts';

// B-27 `ce prompt test`: a client prompt on past filings without activating it. It reads the core output from the core
// cache (no core call), writes only analysis rows with the tenant's scope (layer client), never signals or digests.

export interface ClientDoc {
  id: number;
  stockId: number;
  sha256: string;
  docType: DocType;
  url: string;
  filedAt: Date;
  pages?: number | null;
  stock: { name: string; nseSymbol: string | null; symbol: string };
}

export interface ClientDocRepo {
  textByPage(doc: ClientDoc): Promise<string[]>;
  /** XBRL and computed metric rows of the stock (never LLM, D5), any period. */
  metrics(stockId: number): Promise<{ periodEnd: Date; metricName: string; value: number }[]>;
}

export const docLabel = (d: ClientDoc) => `${d.stock.symbol} ${d.docType} filed ${d.filedAt.toISOString().slice(0, 10)} (#${d.id})`;

/** The card section of one checked client output, with the XBRL figures of the questions that name them (D5). */
export async function clientSection(client: ClientPromptSpec, doc: ClientDoc, output: unknown, repo: ClientDocRepo, textByPage?: string[]): Promise<ClientCardSection> {
  const check = checkClientOutput(client, output, textByPage ?? (await repo.textByPage(doc)));
  const rows = await repo.metrics(doc.stockId);
  const figures = client.questions.flatMap((q) => checklistFigures(rows, q.figures ?? [], doc.filedAt).map((f) => ({ ...f, questionId: q.id })));
  const pagesSent = client.sections.includes('display_facts') && textByPage ? { pagesSent: Math.min(textByPage.length, client.prompt.maxInputPages) } : {};
  const capped = pagesAnalysed(doc.pages ?? textByPage?.length, client.prompt.maxInputPages); // D122 (5)
  return { promptId: client.id, version: client.version, docLabel: docLabel(doc), link: doc.url, ...check, figures, ...pagesSent, ...(capped && { pagesAnalysed: capped }) };
}

/**
 * D66: one document per stock and quarter (the quarter its filing reports), the first doc type of `prefer` that exists;
 * among several of that type, the one with most pages (a deck, not its cover letter), then the latest. `asked` (ids
 * given) limits it to the asked documents' stocks and quarters; each swap or fallback is noted.
 */
export function chooseClientDocs(asked: ClientDoc[] | null, candidates: ClientDoc[], prefer: DocType[]): { docs: ClientDoc[]; notes: string[] } {
  const key = quarterKey;
  const groups = new Map<string, ClientDoc[]>();
  for (const d of asked ?? candidates) groups.set(key(d), []);
  for (const d of [...candidates, ...(asked ?? [])]) {
    const g = groups.get(key(d));
    if (g && !g.some((x) => x.id === d.id)) g.push(d);
  }
  const docs: ClientDoc[] = [];
  const notes: string[] = [];
  for (const [k, g] of groups) {
    const pick = pickSourceDoc(g, prefer);
    if (!pick) continue;
    docs.push(pick);
    const was = asked?.find((d) => key(d) === k);
    if (was && was.id !== pick.id) notes.push(`${pick.stock.symbol}: ${was.docType} #${was.id} → ${pick.docType} #${pick.id} (D66)`);
    if (pick.docType !== prefer[0]) notes.push(`${pick.stock.symbol}: no ${prefer[0]} for the ${k.split('|')[1]} quarter; ${pick.docType} #${pick.id} used`);
  }
  return { docs, notes };
}

export type PromptTestResult =
  | { stopped: true; reserveInr: number; capInr: number; calls: 0 }
  | { stopped: false; reserveInr: number; capInr: number; calls: number; spentInr: number; sections: ClientCardSection[]; failed: { doc: string; error: string }[]; coreMissing: string[] };

/**
 * Before the first call: the worst-case reservation of every first call (D39: input at 1 token per 2 bytes +
 * max_output_tokens). Over the cap → stopped, no call sent. Each call (and repair retry) is still guarded by the client's
 * own per-call check against the same cap.
 */
export async function runPromptTest(o: {
  client: ClientPromptSpec;
  cores: PromptSpec[];
  tenantId: string;
  docs: ClientDoc[];
  repo: ClientDocRepo;
  llm: LLMClient;
  analyses: AnalysisRepo;
  settings: LlmSettings;
  capInr: number;
  log?: (msg: string) => void;
}): Promise<PromptTestResult> {
  const { client, llm, analyses, log = console.error } = o;
  const core = o.cores.find((p) => p.id === client.extends);
  const model = llm.modelFor(client.prompt.modelTier);
  const prepared = [];
  let reserveInr = 0;
  for (const doc of o.docs) {
    const textByPage = await o.repo.textByPage(doc);
    const coreRow = core ? await analyses.find({ docSha256: doc.sha256, promptId: core.id, promptVersion: core.version, model: llm.modelFor(core.modelTier), scope: 'core' }) : null;
    const inputs = clientInputs(client, doc.stock, textByPage, coreRow?.output ?? null);
    const bytes = Buffer.byteLength(client.prompt.system + JSON.stringify([{ role: 'user', content: render(client.prompt.user, inputs) }]));
    const cached = await analyses.find({ docSha256: doc.sha256, promptId: client.id, promptVersion: client.version, model, scope: o.tenantId });
    const reserve = cached ? 0 : worstCaseInr(o.settings, model, bytes, client.prompt.maxOutputTokens ?? o.settings.max_output_tokens);
    log(`  ${docLabel(doc)}: ${textByPage.length} pages, ${bytes} bytes in, core output ${coreRow ? 'cached' : 'not cached (none sent)'}, worst case ${fmtFigures(o.settings, figuresFromInrGst(o.settings, reserve), 2)}${cached ? ' (cached)' : ''}`);
    reserveInr += reserve;
    prepared.push({ doc, textByPage, coreOutput: coreRow?.output ?? null });
  }
  if (reserveInr > o.capInr) return { stopped: true, reserveInr, capInr: o.capInr, calls: 0 };
  const sections: ClientCardSection[] = [];
  const failed: { doc: string; error: string }[] = [];
  let calls = 0;
  let spentInr = 0;
  for (const p of prepared) {
    const r = await analyseClient({ llm, client, tenantId: o.tenantId, repo: analyses, doc: p.doc, stock: p.doc.stock, textByPage: p.textByPage, coreOutput: p.coreOutput, log });
    calls += r.calls;
    if (r.kind === 'new') spentInr += r.costInr;
    if (r.kind === 'failed') failed.push({ doc: docLabel(p.doc), error: r.error });
    else sections.push(await clientSection(client, p.doc, r.output, o.repo, p.textByPage));
  }
  return { stopped: false, reserveInr, capInr: o.capInr, calls, spentInr, sections, failed, coreMissing: prepared.filter((p) => p.coreOutput === null).map((p) => docLabel(p.doc)) };
}
