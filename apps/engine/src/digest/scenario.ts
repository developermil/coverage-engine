import { z } from 'zod';
import type { LlmSettings } from '../config/settings.ts';
import { render } from '../llm/prompt.ts';
import { worstCaseInr } from '../llm/spend.ts';
import { LlmBudgetError, LlmSchemaError, type LLMClient, type PromptSpec } from '../llm/types.ts';
import { rankForCards } from '../signals/score.ts';
import type { SignalRow } from './build.ts';
import { DigestJSON } from './digest-json.ts';

/** D9: the scenario block ends with this, word for word. */
export const SCENARIO_DISCLAIMER = 'Not investment advice.';
/** The signals one scenario call reads (the card's, by severity then newest); the cited set is the cache key. */
export const SCENARIO_MAX_SIGNALS = 10;

/**
 * D9: no point price target, target multiple or rupee figure in a scenario. Checked in code on every line, whatever the
 * prompt says; a hit fails validation (one repair retry, then the card shows no scenario).
 */
export const PRICE_TARGET_PATTERNS: readonly RegExp[] = [
  /(?:₹|\brs\b\.?|\binr\b)\s*[\d,.]*\d/i, // ₹1,250 · Rs. 900 · INR600
  /\d[\d,.]*\s*(?:₹|\brs\b|\binr\b)/i, // 1,250 ₹ · 900 Rs
  /\b(?:price\s+(?:target|objective)|target\s+(?:price|multiple|valuation))\b/i,
  /\bfair\s+value\b/i,
  // a number near target / upside / downside / a valuation multiple; Q3, FY27, H1 are not numbers here
  /\btarget(?:s|ed)?\b[^.;\n]{0,30}(?<![a-z])\d/i, // target ₹1,250 · targets 1250
  /\b(?:upside|downside)\b[^.;\n]{0,30}(?<![a-z])\d/i, // upside to 1500 · downside of 20%
  /\b(?:p\/?e|p\/?b|ev\/?ebitda|multiples?)\b\s*(?:of|at|to|band|range)?\s*(?<![a-z])\d/i, // P/E of 18 · multiple of 2.5
  /(?<![a-z])\d+(?:\.\d+)?\s*x\b/i, // 18x · 2.5 x
  /\b(?:buy|sell|hold|accumulate|reduce)\s+(?:rating|call|recommendation)\b/i,
];

/** The patterns a text matches (empty = clean). */
export const priceTargetHits = (text: string) => PRICE_TARGET_PATTERNS.filter((re) => re.test(text)).map((re) => text.match(re)![0]);

const Line = z.strictObject({ text: z.string().trim().min(1), signal_ids: z.array(z.number().int()).min(1) });
const Lines = z.array(Line).min(1).max(3);

/** The scenario_writer output, checked in code (spec §4 zod for every LLM output); `signalIds` = the ids sent. */
export const scenarioSchema = (signalIds: readonly number[]) =>
  z
    .strictObject({ bull: Lines, base: Lines, bear: Lines, what_to_check: z.array(z.string().trim().min(1)).max(3), disclaimer: z.literal(SCENARIO_DISCLAIMER) })
    .superRefine((o, ctx) => {
      const texts: [string, (string | number)[]][] = [
        ...(['bull', 'base', 'bear'] as const).flatMap((k) => o[k].map((l, i): [string, (string | number)[]] => [l.text, [k, i, 'text']])),
        ...o.what_to_check.map((t, i): [string, (string | number)[]] => [t, ['what_to_check', i]]),
      ];
      for (const [text, path] of texts) {
        const hits = priceTargetHits(text);
        if (hits.length) ctx.addIssue({ code: 'custom', path, message: `no price targets, target multiples, rupee figures or rating words (D9); found "${hits.join('", "')}"` });
      }
      for (const k of ['bull', 'base', 'bear'] as const) {
        o[k].forEach((l, i) => {
          const unknown = l.signal_ids.filter((id) => !signalIds.includes(id));
          if (unknown.length) ctx.addIssue({ code: 'custom', path: [k, i, 'signal_ids'], message: `unknown signal id(s) ${unknown.join(', ')}; cite only ${signalIds.join(', ')}` });
        });
      }
    });
export type ScenarioOutput = z.infer<ReturnType<typeof scenarioSchema>>;

/** What the prompt sees of one stored signal (D38: the filing quote, never the model's own words). */
export interface ScenarioSignal {
  id: number;
  ruleId: string;
  kind: 'quant' | 'qual';
  severity: number;
  text: string;
  page: number | null;
  quote: string | null;
}

/** B-15 cache key: (stock, sorted signal ids, prompt@version, model). */
export interface ScenarioKey {
  stock: string;
  signalIds: string;
  promptId: string;
  promptVersion: number;
  model: string;
}

export interface ScenarioRepo {
  find(key: ScenarioKey): Promise<{ output: unknown } | null>;
  save(row: ScenarioKey & { output: unknown; tokensIn: number; tokensOut: number; costInr: number }): Promise<void>;
}

export class MemoryScenarioRepo implements ScenarioRepo {
  readonly rows: (ScenarioKey & { output: unknown })[] = [];

  async find(k: ScenarioKey) {
    return this.rows.find((r) => r.stock === k.stock && r.signalIds === k.signalIds && r.promptId === k.promptId && r.promptVersion === k.promptVersion && r.model === k.model) ?? null;
  }

  async save(row: ScenarioKey & { output: unknown }) {
    this.rows.push(row);
  }
}

export const signalKey = (signals: readonly { id: number }[]) => [...new Set(signals.map((s) => s.id))].sort((a, b) => a - b).join(',');

export type ScenarioOutcome =
  | { kind: 'cached'; output: ScenarioOutput; calls: 0 }
  | { kind: 'new'; output: ScenarioOutput; calls: number; costInr: number }
  | { kind: 'failed'; error: string; calls: number };

/**
 * B-15: bull/base/bear + what to check next for one stock, regenerated only when its signal set changes (or the prompt
 * version / model): a cached row costs 0 calls. Schema or D9 failures come back as `failed`; budget and billing errors propagate.
 */
export async function writeScenario(o: {
  llm: LLMClient;
  prompt: PromptSpec;
  repo: ScenarioRepo;
  stock: { symbol: string; name: string };
  signals: ScenarioSignal[];
  log?: (msg: string) => void;
}): Promise<ScenarioOutcome> {
  const { llm, prompt, repo, log = console.error } = o;
  const signals = o.signals.slice(0, SCENARIO_MAX_SIGNALS);
  const ids = signals.map((s) => s.id);
  const schema = scenarioSchema(ids);
  const key: ScenarioKey = { stock: o.stock.symbol, signalIds: signalKey(signals), promptId: prompt.id, promptVersion: prompt.version, model: llm.modelFor(prompt.modelTier) };
  const hit = await repo.find(key);
  if (hit) {
    const parsed = schema.safeParse(hit.output);
    if (parsed.success) return { kind: 'cached', output: parsed.data, calls: 0 };
    log(`scenario: cached output for ${o.stock.symbol} no longer validates; re-running`);
  }
  try {
    const r = await llm.completeJson(prompt, scenarioInputs(o.stock, signals), schema);
    await repo.save({ ...key, model: r.model, output: r.data, tokensIn: r.inputTokens, tokensOut: r.outputTokens, costInr: r.costInr });
    return { kind: 'new', output: r.data, calls: r.calls, costInr: r.costInr };
  } catch (err) {
    if (err instanceof LlmSchemaError) return { kind: 'failed', error: err.message, calls: 2 };
    throw err;
  }
}

/** DigestJSON card fields from a scenario (signal ids kept, so the card can point at its numbered signals). */
export const cardScenario = (s: ScenarioOutput) => ({
  scenarios: Object.fromEntries((['bull', 'base', 'bear'] as const).map((k) => [k, s[k].map((l) => ({ text: l.text, signalIds: l.signal_ids }))])) as Record<'bull' | 'base' | 'bear', { text: string; signalIds: number[] }[]>,
  whatToCheck: s.what_to_check,
});

/** The inputs one scenario_writer call gets (spec §4 template inputs of a digest-stage prompt). */
export const scenarioInputs = (stock: { symbol: string; name: string }, signals: ScenarioSignal[]) => ({
  stock: { name: stock.name, nse_symbol: stock.symbol },
  signals: signals.slice(0, SCENARIO_MAX_SIGNALS).map((s) => ({ id: s.id, rule: s.ruleId, kind: s.kind, severity: s.severity, text: s.text, ...(s.kind === 'qual' ? { page: s.page, quote: s.quote } : {}) })),
});

export interface ScenarioTarget {
  stock: { symbol: string; name: string };
  signals: ScenarioSignal[];
}

/**
 * The stocks to write scenarios for: those that get a card (spec §5), or the named ones whatever their score; each with
 * its stored signals inside the score window, in card order (severity desc, then newest). Fixture rows without an id are left out.
 */
export function scenarioTargets(signals: SignalRow[], now: Date, o: { cardThreshold: number; symbols?: string[] }): ScenarioTarget[] {
  const withId = signals.filter((s): s is SignalRow & { id: number } => s.id !== undefined);
  const ranked = rankForCards(o.symbols ? withId.filter((s) => o.symbols!.includes(s.stock.symbol)) : withId, now, o.symbols ? 0 : o.cardThreshold);
  return ranked.map(({ sigs }) => ({
    stock: sigs[0]!.stock,
    signals: sigs.map((s) => ({ id: s.id, ruleId: s.ruleId, kind: s.kind, severity: s.severity, text: s.text, page: s.page, quote: s.quote })),
  }));
}

export interface ScenarioRunReport {
  results: { symbol: string; kind: ScenarioOutcome['kind'] | 'not_run'; output?: ScenarioOutput; error?: string }[];
  reserveInr: number; // worst case of the uncached calls, printed before any call
  calls: number;
  costInr: number;
  stopped?: string; // over the cap before the first call, or the budget reached mid-run
}

/**
 * B-15: scenarios for each target, cached by signal set. The worst case of the uncached calls is computed first; a dry run
 * or a worst case over `capInr` sends nothing. LlmBudgetError mid-run stops the rest (named in `stopped`); billing errors propagate.
 */
export async function runScenarios(o: {
  targets: ScenarioTarget[];
  llm: LLMClient;
  prompt: PromptSpec;
  repo: ScenarioRepo;
  settings: LlmSettings;
  capInr: number;
  dryRun?: boolean;
  log?: (msg: string) => void;
}): Promise<ScenarioRunReport> {
  const { llm, prompt, repo, log = console.error } = o;
  const model = llm.modelFor(prompt.modelTier);
  let reserveInr = 0;
  for (const t of o.targets) {
    const cached = await repo.find({ stock: t.stock.symbol, signalIds: signalKey(t.signals.slice(0, SCENARIO_MAX_SIGNALS)), promptId: prompt.id, promptVersion: prompt.version, model });
    const bytes = Buffer.byteLength(prompt.system + JSON.stringify([{ role: 'user', content: render(prompt.user, scenarioInputs(t.stock, t.signals)) }]));
    const reserve = cached ? 0 : worstCaseInr(o.settings, model, bytes, prompt.maxOutputTokens ?? o.settings.max_output_tokens);
    log(`  ${t.stock.symbol}: ${Math.min(t.signals.length, SCENARIO_MAX_SIGNALS)} signal(s), ${bytes} bytes in, worst case ₹${reserve.toFixed(2)}${cached ? ' (cached)' : ''}`);
    reserveInr += reserve;
  }
  const report: ScenarioRunReport = { results: [], reserveInr, calls: 0, costInr: 0 };
  const notRun = (from: number) => o.targets.slice(from).map((t) => ({ symbol: t.stock.symbol, kind: 'not_run' as const }));
  // after a budget stop each remaining stock still gets its cached output (0 calls); only a new call is not sent
  const cachedOnly = async (from: number) => {
    const out: ScenarioRunReport['results'] = [];
    for (const t of o.targets.slice(from)) {
      const r = await writeScenario({ llm: noCalls(llm), prompt, repo, stock: t.stock, signals: t.signals, log }).catch((err: unknown) => {
        if (err instanceof LlmBudgetError) return null;
        throw err;
      });
      out.push(r?.kind === 'cached' ? { symbol: t.stock.symbol, kind: 'cached', output: r.output } : { symbol: t.stock.symbol, kind: 'not_run' });
    }
    return out;
  };
  if (o.dryRun) return { ...report, results: notRun(0) };
  if (reserveInr > o.capInr) return { ...report, results: await cachedOnly(0), stopped: `worst case ₹${reserveInr.toFixed(2)} > cap ₹${o.capInr}; no call sent` };
  for (const [i, t] of o.targets.entries()) {
    try {
      const r = await writeScenario({ llm, prompt, repo, stock: t.stock, signals: t.signals, log });
      report.calls += r.calls;
      if (r.kind === 'new') report.costInr += r.costInr;
      report.results.push({ symbol: t.stock.symbol, kind: r.kind, ...(r.kind === 'failed' ? { error: r.error } : { output: r.output }) });
    } catch (err) {
      if (!(err instanceof LlmBudgetError)) throw err;
      report.stopped = err.message;
      report.results.push({ symbol: t.stock.symbol, kind: 'not_run' }, ...(await cachedOnly(i + 1)));
      break;
    }
  }
  return report;
}

/** An LLM client that refuses every call as over budget: used to read only the cache once the budget has stopped a run. */
const noCalls = (llm: LLMClient): LLMClient => ({
  modelFor: (tier) => llm.modelFor(tier),
  completeJson: async () => {
    throw new LlmBudgetError('budget stopped this run; cached output only');
  },
});

/** The digest with each card's scenario and what-to-check filled from `bySymbol` (cards without one keep null). */
export function withScenarios(digest: DigestJSON, bySymbol: Map<string, ScenarioOutput>): DigestJSON {
  return DigestJSON.parse({
    ...digest,
    cards: digest.cards.map((c) => {
      const s = bySymbol.get(c.stock.symbol);
      return s ? { ...c, ...cardScenario(s) } : c;
    }),
  });
}

/** `ce scenarios --out`: each stock's block as the card shows it, for review. */
export function renderScenariosMarkdown(rows: { symbol: string; output: ScenarioOutput }[], title: string): string {
  const block = ({ symbol, output: s }: { symbol: string; output: ScenarioOutput }) => [
    `## ${symbol}`, '',
    '| | scenario |', '|---|---|',
    ...(['bull', 'base', 'bear'] as const).map((k) => `| ${k} | ${s[k].map((l) => `${l.text} (signals ${l.signal_ids.join(', ')})`).join('<br>')} |`),
    '', 'What to check next:', ...s.what_to_check.map((x) => `- ${x}`), '', `_${s.disclaimer}_`, '',
  ].join('\n');
  return [title, '', ...rows.map(block)].join('\n');
}
