import { describe, expect, it } from 'vitest';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { renderEmailHtml, renderShortEmailHtml } from '../src/digest/email.ts';
import { composeDigestEmail } from '../src/digest/pdf.ts';
import { FEEDBACK_HINT, feedbackMailto, parseFeedback, readVote, replyDate } from '../src/feedback/feedback.ts';
import { type DigestCards, type FeedbackRepo, type FeedbackRow, feedbackReportFrom, importFeedback } from '../src/feedback/store.ts';

// D120: analysts rate the day's cards by replying to a pre-filled email; `ce feedback import` reads the pasted reply.
const FAKE_TO = 'fake.inbox@example.test'; // never the real SMTP_USER
const KNOWN = ['HDFCBANK', 'M&M', 'BAJAJ-AUTO', 'SBIN'];

describe('readVote: every accepted spelling, any case', () => {
  const yes = ['Y', 'y', 'yes', 'YES', 'Yes', '+', '👍', '👍🏽', '👍️', 'good', 'GOOD', 'useful', 'Useful', 'thumbs up', 'Thumbs Up', 'y.', 'Yes!'];
  const no = ['N', 'n', 'no', 'NO', '-', '👎', '👎🏿', 'bad', 'Bad', 'noise', 'NOISE', 'thumbs down', 'n.'];
  it.each(yes)('%s → Y', (a) => expect(readVote(a)).toBe('Y'));
  it.each(no)('%s → N', (a) => expect(readVote(a)).toBe('N'));
  it.each(['maybe', 'Y but late', '?', 'yn', '++', 'ok', '5'])('%s → unreadable (not guessed)', (a) => expect(readVote(a)).toBeNull());
});

describe('parseFeedback', () => {
  const reply = [
    'Subject: Re: Prebell feedback 2026-11-02',
    'From: Analyst One',
    '',
    'HDFCBANK: y',
    'm&m:  Noise ',
    'BAJAJ-AUTO:',
    'SBIN: maybe later',
    'TCS: Y',
    '> HDFCBANK: N',
    '>> SBIN: Y',
    'Reply Y (useful) or N (noise) next to cards you have a view on. Blank = no vote.',
    'On Mon, 2 Nov 2026 at 08:10, Prebell wrote:',
    '> BAJAJ-AUTO: ',
  ].join('\r\n');
  it('votes, skipped unknown symbols and unreadable answers; quoted and blank lines ignored', () => {
    const r = parseFeedback(reply, KNOWN);
    expect(r.votes).toEqual([
      { symbol: 'HDFCBANK', vote: 'Y', rawText: 'HDFCBANK: y' },
      { symbol: 'M&M', vote: 'N', rawText: 'm&m:  Noise' },
    ]);
    expect(r.unknown).toEqual(['TCS: Y']);
    expect(r.unreadable).toEqual(['SBIN: maybe later']);
  });
  it('the digest date from the subject line; none → null', () => {
    expect(replyDate(reply)).toBe('2026-11-02');
    expect(replyDate('HDFCBANK: y')).toBeNull();
  });
  it('a symbol given twice: the first answer counts, the second is listed', () => {
    const r = parseFeedback('SBIN: y\nSBIN: n', KNOWN);
    expect(r.votes).toEqual([{ symbol: 'SBIN', vote: 'Y', rawText: 'SBIN: y' }]);
    expect(r.unreadable).toEqual(['SBIN: n (second answer for SBIN)']);
  });
});

describe('feedbackMailto: encoding', () => {
  const href = feedbackMailto(FAKE_TO, '2026-11-02', ['HDFCBANK', 'M&M']);
  it('subject and body are percent-encoded: spaces, CRLF newlines, colon, &', () => {
    expect(href.startsWith(`mailto:${FAKE_TO}?subject=`)).toBe(true);
    expect(href).toContain('subject=Prebell%20feedback%202026-11-02&body=');
    expect(href).toContain('HDFCBANK%3A%20%0D%0AM%26M%3A%20');
    expect(href).not.toMatch(/[ \n\r]/);
    const u = new URL(href);
    expect(u.searchParams.get('subject')).toBe('Prebell feedback 2026-11-02');
    expect(u.searchParams.get('body')).toBe(`${FEEDBACK_HINT}\r\n\r\nHDFCBANK: \r\nM&M: `);
  });
  it('round trip: the pre-filled body parses to no votes and nothing skipped', () => {
    const body = new URL(href).searchParams.get('body')!;
    expect(parseFeedback(body, KNOWN)).toEqual({ votes: [], unknown: [], unreadable: [] });
  });
});

describe('the "Rate today\'s cards" link: email body, PDF page 1, never in logs', () => {
  const NOW = new Date('2026-11-02T02:00:00Z');
  const sig = (symbol: string): SignalRow => ({ stock: { symbol, name: symbol }, ruleId: 'guidance_up', kind: 'qual', severity: 5, text: 't', link: 'https://x.test/a.pdf', page: 1, quote: 'q', detectedAt: NOW, filedAt: NOW });
  const footer: DigestFooter = { discovered: 1, analysed: 1, failed: [], needsOcr: [], sourcesUnreachable: [], spendInr: 0, capInr: 200, staleDays: 100, staleStocks: [], backlog: 0, skippedPrompts: [] };
  const d = buildDigest({ forDate: '2026-11-02', now: NOW, signals: [sig('HDFCBANK'), sig('M&M')], footer, maxCards: 20, cardThreshold: 5 });
  it('one link per digest, near the top, only when an address is given', async () => {
    for (const html of [await renderShortEmailHtml(d, { feedbackTo: FAKE_TO }), await renderEmailHtml(d, { feedbackTo: FAKE_TO })]) {
      expect(html.match(/Rate today's cards/g)).toHaveLength(1);
      expect(html.indexOf("Rate today's cards")).toBeLessThan(html.indexOf('data-'));
      expect(html).toContain(`href="mailto:${FAKE_TO}?subject=Prebell%20feedback%202026-11-02&amp;body=`);
    }
    expect(await renderShortEmailHtml(d, {})).not.toContain("Rate today's cards");
  });
  it('composeDigestEmail puts it in the email and the PDF HTML; no log line has the address', async () => {
    const logs: string[] = [];
    let pdfHtml = '';
    const e = await composeDigestEmail({ digest: d, tenantId: 't1', feedbackTo: FAKE_TO, renderPdf: async (h) => { pdfHtml = h; return Buffer.from('%PDF'); }, log: (m) => logs.push(m) });
    expect(e.html).toContain("Rate today's cards");
    expect(pdfHtml).toContain("Rate today's cards");
    const failed = await composeDigestEmail({ digest: d, tenantId: 't1', feedbackTo: FAKE_TO, renderPdf: async () => { throw new Error(`refused ${FAKE_TO}`); }, log: (m) => logs.push(m) });
    expect(failed.html).toContain("Rate today's cards");
    expect(logs.length).toBeGreaterThan(1);
    for (const l of logs) expect(l).not.toContain(FAKE_TO);
  });
});

describe('importFeedback + report (memory repo)', () => {
  class MemRepo implements FeedbackRepo {
    rows: (FeedbackRow & { rawText: string; importBatch: string })[] = [];
    private readonly cards: DigestCards;
    constructor(cards: DigestCards) {
      this.cards = cards;
    }
    async digestCards(date: string) { return date === '2026-11-02' ? this.cards : new Map(); }
    async stockSymbols() { return ['INFY']; }
    async insert(rows: (FeedbackRow & { rawText: string; importBatch: string })[]) {
      let n = 0;
      for (const r of rows) {
        if (this.rows.some((x) => x.tenant === r.tenant && x.digestDate === r.digestDate && x.symbol === r.symbol && x.importBatch === r.importBatch)) continue;
        this.rows.push(r);
        n++;
      }
      return n;
    }
    async all() { return this.rows.map(({ tenant, digestDate, symbol, vote }) => ({ tenant, digestDate, symbol, vote })); }
  }
  const cards: DigestCards = new Map([['t1', [{ symbol: 'HDFCBANK', types: ['nii_shift', 'tone_shift'] }, { symbol: 'SBIN', types: ['asset_quality_shift'] }]]]);
  const reply = 'Subject: Re: Prebell feedback 2026-11-02\nHDFCBANK: Y\nSBIN: noise\nTCS: y\n';
  it('re-importing the same reply adds nothing; another reply adds its votes', async () => {
    const repo = new MemRepo(cards);
    const a = await importFeedback({ repo, text: reply });
    expect(a).toMatchObject({ date: '2026-11-02', tenant: 't1', inserted: 2, unknown: ['TCS: y'] });
    expect((await importFeedback({ repo, text: reply.replace(/\n/g, '\r\n') + '\n\n' })).inserted).toBe(0);
    expect((await importFeedback({ repo, text: 'HDFCBANK: 👎', date: '2026-11-02', tenant: 't1' })).inserted).toBe(1);
    expect(repo.rows).toHaveLength(3);
    const report = await feedbackReportFrom(repo);
    expect(report).toContain('| 2026-11-02 | t1 | HDFCBANK | 1 | 1 |');
    expect(report).toContain('| t1 | 1 | 2 |');
    expect(report).toContain('| nii_shift | 1 | 1 |');
    expect(report).toContain('| asset_quality_shift | 0 | 1 |');
  });
  it('no date anywhere → error; several tenants and no --tenant → error; no card list → stock symbols', async () => {
    await expect(importFeedback({ repo: new MemRepo(cards), text: 'HDFCBANK: y' })).rejects.toThrow(/pass --date/);
    const two: DigestCards = new Map([['t1', []], ['t2', []]]);
    await expect(importFeedback({ repo: new MemRepo(two), text: reply })).rejects.toThrow(/2 tenants \(t1, t2\); pass --tenant/);
    const legacy = await importFeedback({ repo: new MemRepo(new Map([['-', null]])), text: 'INFY: y\nHDFCBANK: y', date: '2026-11-02' });
    expect(legacy).toMatchObject({ tenant: '-', inserted: 1, unknown: ['HDFCBANK: y'] });
  });
});
