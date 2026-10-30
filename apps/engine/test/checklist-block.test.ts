import { describe, expect, it } from 'vitest';
import { MemoryAnalysisRepo } from '../src/analyse/analyse.ts';
import { checkClientOutput, runClientAnalyse } from '../src/analyse/client.ts';
import { renderAnswersMarkdown } from '../src/analyse/client-report.ts';
import { onePerQuarter } from '../src/analyse/client.ts';
import type { SignalRow } from '../src/digest/build.ts';
import type { ClientCardSection, DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml, widthProblems } from '../src/digest/email.ts';
import { parseClientPrompt } from '../src/llm/client-prompt.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt } from '../src/llm/prompt.ts';
import { MemoryAnalyseStageRepo } from '../src/stages/memory-analyse-repo.ts';
import { buildTenantDigests } from '../src/tenants/tenants.ts';

// B-27c (D67): GNPA quoted as "Stage 3" is shown as reported; one results-checklist doc per stock and quarter; every
// checklist answered in the window gets a compact block for its tenant, inside the card when the stock has one.

const CORES = [loadPrompt('results_summary'), loadPrompt('transcript_analysis')];
const YAML = `id: acme_checklist
layer: client
extends: results_summary
version: 2
source_docs: [INVESTOR_PPT, RESULTS]
questions:
  - { id: growth, text: "Growth outlook" }
  - { id: margin, text: "Margin outlook" }
  - { id: asset_quality, text: "Asset quality" }
output_sections: [checklist_answers, display_facts]
system: |
  Answer each question from the document only.
user: |
  {{stock.name}} questions: {{questions}}
  {{doc.text}}
`;
const PAGES = [
  'Q2 FY27 investor presentation.',
  'Loan growth guidance of 18 to 20 per cent maintained for FY27. Gross NPA stood at 1.05% and Net NPA at 0.45% as of 30 September 2026.',
  'Gross Stage 3 assets were 4.65% and net Stage 3 assets were 2.31% at the end of the quarter.',
];
const OUT = {
  checklist_answers: [
    { question_id: 'growth', addressed: true, answer: 'Guidance of 18-20% maintained.', page: 2, quote: 'Loan growth guidance of 18 to 20 per cent maintained for FY27.' },
    { question_id: 'margin', addressed: false, answer: '', page: 0, quote: '' },
    { question_id: 'asset_quality', addressed: false, answer: '', page: 0, quote: '' },
  ],
  display_facts: [] as { label: string; value: string; page: number; quote: string }[],
};
const FOOTER: DigestFooter = { discovered: 0, analysed: 0, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 0, capInr: 200, staleDays: 120, staleStocks: [], backlog: 0, skippedPrompts: [] };
const NOW = new Date('2026-10-26T02:00:00Z');

describe('Stage 3 label (D67 (1), session-16 Q1)', () => {
  it('a "Stage 3" fact whose quote says GNPA/NNPA, not Stage 3, is stored and shown as GNPA / NNPA (reported)', () => {
    const c = parseClientPrompt(YAML, CORES);
    const facts = [
      { label: 'gross_stage3_pct', value: '1.05%', page: 2, quote: 'Gross NPA stood at 1.05% and Net NPA at 0.45%' },
      { label: 'net_stage3_pct', value: '0.45%', page: 2, quote: 'Gross NPA stood at 1.05% and Net NPA at 0.45%' },
    ];
    const npa = checkClientOutput(c, { ...OUT, display_facts: facts }, PAGES);
    expect(npa.facts.map((f) => [f.label, f.value])).toEqual([['gnpa_pct_reported', '1.05%'], ['nnpa_pct_reported', '0.45%']]);
    const stage3 = checkClientOutput(c, { ...OUT, display_facts: [{ label: 'gross_stage3_pct', value: '4.65%', page: 3, quote: 'Gross Stage 3 assets were 4.65% and net Stage 3 assets were 2.31%' }] }, PAGES);
    expect(stage3.facts.map((f) => f.label)).toEqual(['gross_stage3_pct']);
    const md = renderAnswersMarkdown([{ promptId: c.id, version: c.version, docLabel: 'HFC INVESTOR_PPT', link: 'u', ...npa, figures: [] }]);
    expect(md).toContain('GNPA (reported) 1.05%');
    expect(md).toContain('NNPA (reported) 0.45%');
    expect(md).not.toMatch(/Stage 3 1\.05/);
  });
});

describe('one results-checklist doc per stock and quarter (D67 (2), session-16 Q3)', () => {
  const doc = (id: number, stockId: number, docType: 'RESULTS' | 'INVESTOR_PPT' | 'TRANSCRIPT', filedAt: string, pages = 10) => ({ id, stockId, docType, filedAt: new Date(filedAt), pages });

  it('onePerQuarter: the deck (most pages) for the quarter, else the results PDF; other quarters and stocks apart', () => {
    const docs = [doc(15, 1, 'RESULTS', '2026-10-24T11:31:57Z', 40), doc(11, 1, 'INVESTOR_PPT', '2026-10-24T11:56:52Z', 38), doc(10, 1, 'INVESTOR_PPT', '2026-10-24T11:50:00Z', 2),
      doc(9, 1, 'RESULTS', '2026-07-20T10:00:00Z'), doc(156, 2, 'RESULTS', '2026-10-23T09:07:24Z')];
    expect(onePerQuarter(docs, ['INVESTOR_PPT', 'RESULTS']).map((d) => d.id).sort((a, b) => a - b)).toEqual([9, 11, 156]);
  });

  it('activated path: the results PDF answered first, then a deck filed → 1 call on the deck, never a second section; transcripts keep their own', async () => {
    const c = parseClientPrompt(YAML, CORES);
    const t = parseClientPrompt(YAML.replace('id: acme_checklist', 'id: acme_transcript').replace('extends: results_summary', 'extends: transcript_analysis').replace(/source_docs:.*\n/, ''), CORES);
    const stage = new MemoryAnalyseStageRepo();
    const stock = { name: 'Bank', nseSymbol: 'BANK' };
    stage.add({ stockId: 1, sha256: '1'.repeat(64), docType: 'RESULTS', stock, pages: PAGES, filedAt: new Date('2026-10-24T11:31:57Z'), pageCount: 40 });
    stage.add({ stockId: 1, sha256: '2'.repeat(64), docType: 'TRANSCRIPT', stock, pages: PAGES, filedAt: new Date('2026-10-25T11:00:00Z'), pageCount: 20 });
    const analyses = new MemoryAnalysisRepo();
    const llm = new FakeLLMClient(() => OUT);
    const tenants = [{ id: 'acme', stockIds: [1], clients: [c, t] }];
    const first = await runClientAnalyse({ tenants, cores: CORES, llm, repo: stage, analyses, log: () => {} });
    expect([first.byTenant.acme, first.llmCalls]).toEqual([{ new: 2, cached: 0, failed: 0 }, 2]);

    stage.add({ stockId: 1, sha256: '3'.repeat(64), docType: 'INVESTOR_PPT', stock, pages: PAGES, filedAt: new Date('2026-10-24T11:56:52Z'), pageCount: 38 });
    const second = await runClientAnalyse({ tenants, cores: CORES, llm, repo: stage, analyses, log: () => {} });
    expect([second.byTenant.acme, second.llmCalls]).toEqual([{ new: 1, cached: 1, failed: 0 }, 1]); // the deck; the transcript is cached
    expect(analyses.rows.filter((r) => r.promptId === 'acme_checklist').map((r) => r.documentId)).toEqual([1, 3]);
    // what the digest shows: of the answered docs, one per stock and quarter → the deck replaces the results PDF
    const answered = stage.rows.filter((r) => r.docType !== 'TRANSCRIPT').map((r) => ({ id: r.id, stockId: r.stockId, docType: r.docType, filedAt: r.filedAt!, pages: r.pageCount }));
    expect(onePerQuarter(answered, c.sourceDocs!).map((d) => d.id)).toEqual([3]);
  });
});

describe('always-show compact checklist block (D67 (3), Milind’s card 25 Oct 21:10 IST)', () => {
  const c = parseClientPrompt(YAML, CORES);
  const section = (sym: string, docType = 'INVESTOR_PPT'): ClientCardSection => ({
    promptId: c.id, version: c.version, docLabel: `${sym} ${docType} filed 2026-10-24 (#1)`, link: `https://x/${sym}.pdf`, ...checkClientOutput(c, OUT, PAGES), figures: [],
  });
  const stocks = [
    { id: 1, isin: 'INE000000001', nseSymbol: 'BIGBANK', bseCode: '500001' },
    { id: 2, isin: 'INE000000002', nseSymbol: 'MIDHFC', bseCode: '500002' },
    { id: 3, isin: 'INE000000003', nseSymbol: 'SMALLNBFC', bseCode: '500003' },
  ];
  // the top-50 list order (market cap): BIGBANK, MIDHFC, SMALLNBFC; stock ids are not in that order
  const tenants = [{ id: 'acme', stockIds: [1, 2, 3], isins: ['INE000000001', 'INE000000002', 'INE000000003'] }, { id: 'milind', stockIds: [1, 2, 3] }];
  const signal: SignalRow = { stock: { symbol: 'MIDHFC', name: 'Mid HFC' }, ruleId: 'nii_shift', kind: 'quant', severity: 5, text: 'NII up', link: 'https://x/r.pdf', page: null, quote: null, detectedAt: NOW };
  const build = (signals: SignalRow[]) => buildTenantDigests({
    tenants, stocks, forDate: '2026-10-26', now: NOW, signals, footer: FOOTER, maxCards: 20, cardThreshold: 4,
    client: new Map([['acme', new Map([['SMALLNBFC', [section('SMALLNBFC')]], ['BIGBANK', [section('BIGBANK'), section('BIGBANK', 'TRANSCRIPT')]], ['MIDHFC', [section('MIDHFC')]]])]]),
  });
  const of = (out: ReturnType<typeof build>, id: string) => out.find((x) => x.tenantId === id)!.digest;

  it('(a) a filing with checklist answers and no signal gets a block, for the owning tenant only, in top-50 order', () => {
    const out = build([]);
    expect(of(out, 'acme').cards).toEqual([]);
    expect(of(out, 'acme').checklistUpdates!.map((u) => [u.symbol, u.sections.length])).toEqual([['BIGBANK', 2], ['MIDHFC', 1], ['SMALLNBFC', 1]]);
    expect(of(out, 'milind').checklistUpdates).toBeUndefined();
  });

  it('(b) a stock with a card shows its checklist once, inside the card', async () => {
    const out = build([signal]);
    const d = of(out, 'acme');
    expect(d.cards.map((x) => [x.stock.symbol, x.client?.length])).toEqual([['MIDHFC', 1]]);
    expect(d.checklistUpdates!.map((u) => u.symbol)).toEqual(['BIGBANK', 'SMALLNBFC']);
    const html = await renderEmailHtml(d);
    expect(html.match(/data-client="acme_checklist"/g)).toHaveLength(1); // MIDHFC's, in the card
    expect(html.match(/data-checklist-update="MIDHFC"/g)).toBeNull();
  });

  it('(c) the email renders the card checklist and the "Checklist updates" section: one line per answer with a page link, not addressed collapsed', async () => {
    const html = await renderEmailHtml(of(build([signal]), 'acme'));
    expect(html).toContain('Checklist updates (2)');
    expect(html.match(/data-checklist-update="BIGBANK"/g)).toHaveLength(1);
    expect(html.indexOf('data-card="MIDHFC"')).toBeLessThan(html.indexOf('Checklist updates'));
    expect(html.indexOf('data-checklist-update="BIGBANK"')).toBeLessThan(html.indexOf('data-checklist-update="SMALLNBFC"'));
    expect(html).toContain('https://x/BIGBANK.pdf#page=2');
    expect(html).toMatch(/Not addressed:(<!-- -->)? Margin outlook · Asset quality/);
    expect(widthProblems(html)).toEqual([]);
    expect(await renderEmailHtml(of(build([signal]), 'milind'))).not.toContain('Checklist updates');
  });

  it('(d) a core-watchlist stock outside the tenant list (ANGELONE, CANFINHOME: D76 (6)) never reaches its digest', () => {
    const extra = [{ id: 4, isin: 'INE000000004', nseSymbol: 'ANGELONE', bseCode: '500004' }, { id: 5, isin: 'INE000000005', nseSymbol: 'CANFINHOME', bseCode: '500005' }];
    const big = (sym: string): SignalRow => ({ ...signal, stock: { symbol: sym, name: sym }, severity: 9 });
    const out = buildTenantDigests({
      tenants: [tenants[0]!], stocks: [...stocks, ...extra], forDate: '2026-10-26', now: NOW, signals: [big('ANGELONE'), big('CANFINHOME'), signal], footer: FOOTER, maxCards: 20, cardThreshold: 4,
      client: new Map([['acme', new Map([['ANGELONE', [section('ANGELONE')]], ['CANFINHOME', [section('CANFINHOME')]], ['MIDHFC', [section('MIDHFC')]]])]]),
    });
    const json = JSON.stringify(of(out, 'acme'));
    expect(of(out, 'acme').cards.map((x) => x.stock.symbol)).toEqual(['MIDHFC']);
    expect(json).not.toMatch(/ANGELONE|CANFINHOME/);
  });
});

describe('email text (session-17 answers, D68)', () => {
  const c = parseClientPrompt(YAML, CORES);
  const out = { ...OUT, checklist_answers: [{ ...OUT.checklist_answers[0]!, answer: "Management's 'One Bank' plan: M&A <paused>." }, ...OUT.checklist_answers.slice(1)] };
  const section: ClientCardSection = { promptId: c.id, version: c.version, docLabel: 'BIGBANK INVESTOR_PPT filed 2026-10-24 (#1)', link: 'https://x/BIGBANK.pdf', ...checkClientOutput(c, out, PAGES), figures: [] };
  const LONG = 'https://api.bseindia.com/BseIndiaAPI/api/Corp_FinanceResult_ng_new/w?SCRIP_CD=542867&FlagDur=7&HFQ=&ISUBGROUP_CODE=&segment=C';
  const footer: DigestFooter = {
    ...FOOTER,
    failed: [{ label: 'IDFCFIRSTB #10', url: 'https://www.bseindia.com/XBRLFILES/FourOneUploadDocument/IFBanking_539437_24102026174745.xml', error: `HTTP 404 from ${LONG}` }],
    sourcesUnreachable: [`xbrl: 1 failed: CSBBANK #43: stopped after #4 404; not sending ${LONG}`],
  };
  const render = () => renderEmailHtml(buildTenantDigests({
    tenants: [{ id: 'acme', stockIds: [1], isins: ['INE000000001'] }], stocks: [{ id: 1, isin: 'INE000000001', nseSymbol: 'BIGBANK', bseCode: '500001' }],
    forDate: '2026-10-26', now: NOW, signals: [], footer, maxCards: 20, cardThreshold: 4, client: new Map([['acme', new Map([['BIGBANK', [section]]])]]),
  })[0]!.digest);

  it("an answer with ' and & is escaped once: a literal apostrophe, &amp; once, no numeric entity", async () => {
    const html = await render();
    expect(html).toContain('Management\'s \'One Bank\' plan: M&amp;A &lt;paused&gt;.');
    expect(html).not.toMatch(/&#x27;|&#39;|&amp;amp;|&amp;#/);
  });

  it('footer error texts show host + short path + "…", the link keeps the full URL, and the 600 px check passes', async () => {
    const html = await render();
    expect(html).toContain('HTTP 404 from api.bseindia.com/BseIndiaAPI/…');
    expect(html).toContain('not sending api.bseindia.com/BseIndiaAPI/…');
    expect(html).toContain('href="https://www.bseindia.com/XBRLFILES/FourOneUploadDocument/IFBanking_539437_24102026174745.xml"');
    expect(html).not.toContain('Corp_FinanceResult_ng_new');
    expect(widthProblems(html)).toEqual([]);
  });
});
