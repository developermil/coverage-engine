import { describe, expect, it } from 'vitest';
import { analyseDocument, MemoryAnalysisRepo } from '../src/analyse/analyse.ts';
import { FakeLLMClient } from '../src/llm/fake.ts';
import { loadPrompt } from '../src/llm/prompt.ts';
import { type DedupeDoc, duplicateAnalyses, linkDuplicates, runDedupe, toAnalyse } from '../src/stages/dedupe.ts';
import { MemoryDedupeRepo } from '../src/stages/memory-dedupe-repo.ts';

const ist = (s: string) => new Date(`${s}+05:30`);
let nextId = 1;
const doc = (p: Partial<DedupeDoc> & Pick<DedupeDoc, 'source' | 'filedAt'>): DedupeDoc => ({
  id: nextId++, stockId: 1, docType: 'RESULTS', sha256: null, status: 'discovered', dupOfId: null, ...p,
});

describe('cross-source dedupe (B-19, D21, F8)', () => {
  it('the same PDF on BSE and NSE is one group; BSE is the copy kept', () => {
    const nse = doc({ source: 'nse', filedAt: ist('2026-10-18T17:02:00'), sha256: 'aa', status: 'fetched' });
    const bse = doc({ source: 'bse', filedAt: ist('2026-10-18T17:05:00'), sha256: 'aa', status: 'fetched' });
    expect(linkDuplicates([nse, bse])).toEqual(new Map([[nse.id, { canonical: bse.id, reason: 'sha256' }]]));
  });

  it('a near-dup (other bytes, same stock + type, filed within 1 day on the other exchange) is linked to the BSE copy', () => {
    const bse = doc({ source: 'bse', filedAt: ist('2026-10-18T17:05:00'), sha256: 'aa', status: 'fetched' });
    const nse = doc({ source: 'nse', filedAt: ist('2026-10-19T16:00:00'), sha256: 'bb', status: 'fetched' });
    const late = doc({ source: 'nse', filedAt: ist('2026-10-19T18:00:00') }); // 1 day + 55 min: not linked
    const otherType = doc({ source: 'nse', filedAt: ist('2026-10-18T17:06:00'), docType: 'TRANSCRIPT' });
    const otherStock = doc({ source: 'nse', filedAt: ist('2026-10-18T17:06:00'), stockId: 2 });
    const links = linkDuplicates([bse, nse, late, otherType, otherStock]);
    expect(links).toEqual(new Map([[nse.id, { canonical: bse.id, reason: 'near' }]]));
  });

  it('two filings on the same exchange are never near-dups (a results PDF and its board outcome stay apart)', () => {
    const a = doc({ source: 'bse', filedAt: ist('2026-10-18T17:05:00') });
    const b = doc({ source: 'bse', filedAt: ist('2026-10-18T17:20:00') });
    const n = doc({ source: 'nse', filedAt: ist('2026-10-18T17:21:00') });
    expect(linkDuplicates([a, b, n])).toEqual(new Map([[n.id, { canonical: b.id, reason: 'near' }]])); // nearest in time
  });

  it('an NSE-only filing is kept; a failed BSE copy is not a canonical; OTHER is ignored', () => {
    const failed = doc({ source: 'bse', filedAt: ist('2026-10-18T17:05:00'), status: 'failed' });
    const nse = doc({ source: 'nse', filedAt: ist('2026-10-18T17:06:00') });
    const other = [doc({ source: 'bse', filedAt: ist('2026-10-18T10:00:00'), docType: 'OTHER' }), doc({ source: 'nse', filedAt: ist('2026-10-18T10:00:00'), docType: 'OTHER' })];
    expect(linkDuplicates([failed, nse, ...other])).toEqual(new Map());
  });

  it('the stage writes links, clears stale ones, and is idempotent', async () => {
    const bse = doc({ source: 'bse', filedAt: ist('2026-10-18T17:05:00') });
    const nse = doc({ source: 'nse', filedAt: ist('2026-10-18T17:06:00') });
    const stale = doc({ source: 'nse', filedAt: ist('2026-09-01T10:00:00'), dupOfId: bse.id });
    const repo = new MemoryDedupeRepo([bse, nse, stale]);
    expect(await runDedupe({ repo })).toMatchObject({ ok: true, nIn: 3, nOut: 2, linked: 1, bySha: 0, near: 1, cleared: 1 });
    expect(repo.docs.map((d) => d.dupOfId)).toEqual([null, bse.id, null]);
    expect(await runDedupe({ repo })).toMatchObject({ nOut: 0, linked: 1 });
  });

  it('on a BSE + NSE union, every filing is analysed once: 0 duplicate analyses (FakeLLM, sha256-keyed cache)', async () => {
    const pairs = [
      ['2026-10-18T17:05:00', 'r1', 'r1'], // identical bytes on both exchanges
      ['2026-07-20T16:40:00', 'r2', 'r2-nse'], // NSE re-stamped the PDF
      ['2026-10-19T09:00:00', 't1', 't1'],
    ] as const;
    const docs: DedupeDoc[] = [];
    for (const [at, b, n] of pairs) {
      docs.push(doc({ source: 'bse', filedAt: ist(at), sha256: b, status: 'fetched' }));
      docs.push(doc({ source: 'nse', filedAt: new Date(ist(at).getTime() + 3 * 60_000), sha256: n, status: 'fetched' }));
    }
    docs.push(doc({ source: 'nse', filedAt: ist('2026-08-01T10:00:00'), sha256: 'nse-only', status: 'fetched' }));
    docs.push(doc({ source: 'bse', filedAt: ist('2026-10-18T17:05:00'), sha256: 'r1', status: 'fetched', stockId: 1 })); // BSE filed it twice
    const repo = new MemoryDedupeRepo(docs);
    await runDedupe({ repo });

    const prompt = loadPrompt('results_summary');
    const out = { headline: 'h', qual_signals: [], drivers: [], guidance: '', red_flags: [] };
    const llm = new FakeLLMClient(Array.from({ length: 20 }, () => out));
    const analyses = new MemoryAnalysisRepo();
    for (const d of toAnalyse(repo.docs)) {
      await analyseDocument({ llm, prompt, repo: analyses, doc: { id: d.id, sha256: d.sha256! }, stock: { name: 'X', nseSymbol: 'X' }, textByPage: ['p'], prevMetrics: {}, log: () => {} });
    }
    expect(llm.calls).toBe(4); // r1, r2, t1, nse-only
    expect(duplicateAnalyses(repo.docs, analyses.rows)).toEqual([]);
  });

  it('duplicateAnalyses reports two analyses of one filing (same bytes, or near-dups across exchanges)', () => {
    const bse = doc({ source: 'bse', filedAt: ist('2026-10-18T17:05:00'), sha256: 'x', status: 'fetched' });
    const nse = doc({ source: 'nse', filedAt: ist('2026-10-18T17:08:00'), sha256: 'y', status: 'fetched' });
    const rows = [bse, nse].map((d) => ({ documentId: d.id, docSha256: d.sha256! }));
    expect(duplicateAnalyses([bse, nse], rows)).toEqual([{ a: bse.id, b: nse.id, reason: 'near' }]);
  });

  // D34 (a): a near link stands only when no better candidate on the same exchange is within 1 h of the kept copy.
  it('once fetched, a different-bytes copy is not linked when the BSE PDF already has its same-bytes twin on NSE (DABUR 29 Jul)', () => {
    const bse = doc({ source: 'bse', filedAt: ist('2026-07-29T16:35:00'), sha256: 'res', status: 'fetched' });
    const twin = doc({ source: 'nse', filedAt: ist('2026-07-29T16:40:00'), sha256: 'res', status: 'fetched' });
    const other = doc({ source: 'nse', filedAt: ist('2026-07-29T16:51:00'), sha256: 'mgmt', status: 'fetched' }); // change in senior management
    const docs = [bse, twin, other];
    expect(linkDuplicates(docs)).toEqual(new Map([[twin.id, { canonical: bse.id, reason: 'sha256' }]]));
    expect(toAnalyse(docs).map((d) => d.id)).toEqual([bse.id, other.id]); // both filings analysed
    expect(duplicateAnalyses(docs, toAnalyse(docs).map((d) => ({ documentId: d.id, docSha256: d.sha256! })))).toEqual([]);
  });

  it('before fetch, only the nearest copy within 1 h is linked; a later filing of the same type is fetched on its own', () => {
    const bse = doc({ source: 'bse', filedAt: ist('2026-07-23T16:11:00') });
    const near = doc({ source: 'nse', filedAt: ist('2026-07-23T16:14:00') });
    const later = doc({ source: 'nse', filedAt: ist('2026-07-23T16:52:00') });
    expect(linkDuplicates([bse, near, later])).toEqual(new Map([[near.id, { canonical: bse.id, reason: 'near' }]]));
  });

  it('candidates more than 1 h from the BSE copy do not compete: both stay linked, as in B-19', () => {
    const bse = doc({ source: 'bse', filedAt: ist('2026-07-23T16:11:00') });
    const a = doc({ source: 'nse', filedAt: ist('2026-07-23T19:00:00') });
    const b = doc({ source: 'nse', filedAt: ist('2026-07-23T20:00:00') });
    expect(linkDuplicates([bse, a, b])).toEqual(new Map([[a.id, { canonical: bse.id, reason: 'near' }], [b.id, { canonical: bse.id, reason: 'near' }]]));
  });
});

describe('same text, other bytes (session 28: IDFCFIRSTB Q1FY27 transcript filed twice on NSE)', () => {
  // ce_nse26 docs 1357 (07:37 UTC) and 1356 (08:13 UTC): other PDF bytes, one extracted text (text_ref ca6de77b…)
  const ref = 'ca/ca6de77bce60260b7519e25a564b2c14b9be0a693da1ff5e989f6563f2e46025';
  it('a refiled document whose extracted text is the same is linked to the first copy (reason text) and not analysed', () => {
    const first = doc({ source: 'nse', filedAt: new Date('2026-07-31T07:37:08Z'), docType: 'TRANSCRIPT', sha256: 'aa8c6a47', status: 'analysed', textRef: ref });
    const again = doc({ source: 'nse', filedAt: new Date('2026-07-31T08:13:45Z'), docType: 'TRANSCRIPT', sha256: '9e14e60e', status: 'analysed', textRef: ref });
    expect(linkDuplicates([again, first])).toEqual(new Map([[again.id, { canonical: first.id, reason: 'text' }]]));
    expect(duplicateAnalyses([first, again], [{ documentId: first.id, docSha256: 'aa8c6a47' }, { documentId: again.id, docSha256: '9e14e60e' }]))
      .toEqual([{ a: first.id, b: again.id, reason: 'text' }]);
  });

  it('other text, another stock or another doc type is not linked by text', () => {
    const a = doc({ source: 'nse', filedAt: new Date('2026-07-31T07:37:08Z'), docType: 'TRANSCRIPT', sha256: 'a', status: 'analysed', textRef: ref });
    const b = doc({ source: 'nse', filedAt: new Date('2026-07-31T08:13:45Z'), docType: 'TRANSCRIPT', sha256: 'b', status: 'analysed', textRef: 'ca/other' });
    const c = doc({ source: 'nse', filedAt: new Date('2026-07-31T08:13:45Z'), docType: 'TRANSCRIPT', sha256: 'c', status: 'analysed', textRef: ref, stockId: 2 });
    const d = doc({ source: 'nse', filedAt: new Date('2026-07-31T08:13:45Z'), docType: 'INVESTOR_PPT', sha256: 'd', status: 'analysed', textRef: ref });
    expect(linkDuplicates([a, b, c, d])).toEqual(new Map());
  });
});

describe('a transcript fetched from a link letter is never a copy of its letter (S37: AXISBANK #2735 → #2623)', () => {
  it('the fetched transcript stays canonical and is analysed; the letter keeps its own row', () => {
    const letter = doc({ id: 2623, source: 'nse', docType: 'TRANSCRIPT', filedAt: ist('2026-10-26T20:32:00'), sha256: 'l'.repeat(64), status: 'extracted', textRef: 'letter' });
    const call = doc({ id: 2735, source: 'link', docType: 'TRANSCRIPT', filedAt: ist('2026-10-26T20:32:00'), sha256: 't'.repeat(64), status: 'extracted', textRef: 'call', linkOfId: 2623 });
    const links = linkDuplicates([letter, call]);
    expect(links.get(2735)).toBeUndefined();
    expect(links.get(2623)).toBeUndefined();
    expect(toAnalyse([letter, call].map((d) => ({ ...d, dupOfId: links.get(d.id)?.canonical ?? null }))).map((d) => d.id)).toContain(2735);
  });

  it('nor of another exchange\'s copy of the letter (the BSE copy is kept, the NSE letter near-links to it)', () => {
    const bse = doc({ source: 'bse', docType: 'TRANSCRIPT', filedAt: ist('2026-10-26T20:30:00'), sha256: 'b'.repeat(64), status: 'extracted' });
    const nse = doc({ source: 'nse', docType: 'TRANSCRIPT', filedAt: ist('2026-10-26T20:32:00'), sha256: 'n'.repeat(64), status: 'extracted' });
    const call = doc({ source: 'link', docType: 'TRANSCRIPT', filedAt: ist('2026-10-26T20:32:00'), sha256: 'c'.repeat(64), status: 'extracted', linkOfId: nse.id });
    const links = linkDuplicates([bse, nse, call]);
    expect(links.get(nse.id)).toEqual({ canonical: bse.id, reason: 'near' });
    expect(links.get(call.id)).toBeUndefined();
  });

  it('the same transcript bytes fetched via two letters are still one filing (sha256)', () => {
    const a = doc({ source: 'link', docType: 'TRANSCRIPT', filedAt: ist('2026-10-26T20:32:00'), sha256: 'x'.repeat(64), status: 'extracted', linkOfId: 1 });
    const b = doc({ source: 'link', docType: 'TRANSCRIPT', filedAt: ist('2026-10-26T20:40:00'), sha256: 'x'.repeat(64), status: 'extracted', linkOfId: 2 });
    expect(linkDuplicates([a, b]).get(b.id)).toEqual({ canonical: a.id, reason: 'sha256' });
  });
});
