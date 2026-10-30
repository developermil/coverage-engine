import { describe, expect, it } from 'vitest';
import { buildDigest, type SignalRow } from '../src/digest/build.ts';
import type { DigestFooter } from '../src/digest/digest-json.ts';
import { digestDay, renderEmailHtml, renderShortEmailHtml, widthProblems } from '../src/digest/email.ts';
import { composeDigestEmail, pdfName, printHtml } from '../src/digest/pdf.ts';
import { liveSubject, parseRecipients, routeEmails, type TenantEmail, withGreeting } from '../src/digest/recipients.ts';
import { MemoryDigestSendRepo, sendDigestOnce } from '../src/digest/send-once.ts';

const T = 'analyst-bfsi-01';
const SMTP_USER = 'owner@example.test';
const NOW = new Date('2026-11-02T02:00:00Z'); // Mon 2 Nov, 07:30 IST
const PDF = 'https://nsearchives.nseindia.com/corporate/AXIS_29102026.pdf';
const sig = (symbol: string, severity: number, over: Partial<SignalRow> = {}): SignalRow => ({
  stock: { symbol, name: `${symbol} Limited` }, ruleId: 'demand_inflection', kind: 'qual', severity, text: `${symbol} says demand improved`,
  link: PDF, page: 3, quote: 'Rural demand improved sequentially', detectedAt: NOW, filedAt: NOW, ...over,
});
const footer: DigestFooter = {
  discovered: 41, analysed: 30, failed: [{ label: 'X RESULTS', url: PDF, error: 'schema' }], needsOcr: [{ label: 'Y AR', url: PDF }], sourcesUnreachable: ['bse: 403'],
  spendInr: 46.52, capInr: 200, staleDays: 100, staleStocks: [], backlog: 3, skippedPrompts: [], linkOnly: [],
  bse: { date: '2026-11-02', api: 0, apiCap: 300, www: 0, wwwCap: 60, paused: true, pausedSince: '2026-11-02 05:30 IST (403)' },
};
const d = buildDigest({ forDate: '2026-11-02', now: NOW, signals: ['AAA', 'BBB'].flatMap((s) => [sig(s, 5), sig(s, 4, { ruleId: 'tone_shift' })]), footer, maxCards: 20, cardThreshold: 5 });
const OPS = ['₹', '$', 'budget', 'BSE requests', 'paused', 'backlog', 'Deferred', 'failed', 'Failed', 'needs OCR', 'LLM', 'Sources unreachable'];
const text = (html: string) => html.replace(/<[^>]+>/g, ' ');
const noOps = (html: string) => OPS.filter((w) => text(html).includes(w));

describe('analyst-facing subject (D116, Milind 30 Oct)', () => {
  it('N = 0, 1, 6; no tenant id', () => {
    expect(liveSubject('2026-11-02', 6)).toBe('Prebell digest, Mon 2 Nov: 6 stocks worth a look');
    expect(liveSubject('2026-11-02', 1)).toBe('Prebell digest, Mon 2 Nov: 1 stock worth a look');
    expect(liveSubject('2026-11-02', 0)).toBe('Prebell digest, Mon 2 Nov: nothing cleared the bar today');
  });
  it('shadow keeps the tenant id for Milind', () => {
    const r = routeEmails({ emails: [{ tenantId: T, stockCount: 50, subject: liveSubject('2026-11-02', 6), html: 'a' }], live: false, smtpUser: SMTP_USER, env: {}, log: () => {} });
    expect(r.map((e) => e.subject)).toEqual(['[SHADOW analyst-bfsi-01] Prebell digest, Mon 2 Nov: 6 stocks worth a look']);
  });
  it('heading "Prebell digest, Mon 2 Nov 2026"; the PDF name has no tenant id', async () => {
    expect(digestDay('2026-11-02', true)).toBe('Mon 2 Nov 2026');
    for (const html of [await renderEmailHtml(d, { audience: 'analyst', stocks: 50 }), await renderShortEmailHtml(d, { audience: 'analyst', stocks: 50 })]) {
      expect(html).toContain('Prebell digest, Mon 2 Nov 2026');
      expect(html).not.toContain(T);
      expect(html).not.toContain('Coverage digest');
    }
    expect(pdfName('2026-11-02')).toBe('prebell-digest-2026-11-02.pdf');
  });
});

describe('recipients: `Name <addr>` or bare addr (D116)', () => {
  it('parses names, bare addresses, spaces and a trailing comma', () => {
    expect(parseRecipients(' Asha Rao <a@x.test>, b@y.test ,  "Dev K" < c@z.test > ,')).toEqual([
      { name: 'Asha Rao', addr: 'a@x.test' }, { name: null, addr: 'b@y.test' }, { name: 'Dev K', addr: 'c@z.test' },
    ]);
    expect(parseRecipients('')).toEqual([]);
  });
  it('greeting "Hi <Name>," first in the body; none for a bare address; the name is escaped', () => {
    const html = '<html><body><div><h2>Prebell digest</h2></div></body></html>';
    expect(withGreeting(html, 'Asha')).toMatch(/<p[^>]*>Hi Asha,<\/p><h2>/);
    expect(withGreeting(html, null)).toBe(html);
    expect(withGreeting(html, 'A<b>')).toContain('Hi A&lt;b&gt;,');
  });
});

describe('analyst copy without internal ops rows (D116)', () => {
  it('the analyst short email and full HTML/PDF source have no spend, BSE, backlog, failed, OCR or model rows; one coverage line', async () => {
    const short = await renderShortEmailHtml(d, { audience: 'analyst', stocks: 50 });
    const full = await renderEmailHtml(d, { audience: 'analyst', stocks: 50 });
    expect(noOps(short)).toEqual([]);
    expect(noOps(printHtml(full))).toEqual([]);
    for (const h of [short, full]) expect(h).toContain('Checked 41 filings across 50 stocks in the last 24 h');
  });
  it('the ops version (Milind) still has all of it', async () => {
    const ops = await renderShortEmailHtml(d);
    for (const w of ['₹', 'BSE requests', 'paused', 'Deferred', 'Failed', 'Sources unreachable']) expect(text(ops)).toContain(w);
  });
  it('compose: one PDF (the analyst copy) shared by the analyst email and the ops copy; fallback keeps the split', async () => {
    let renders = 0;
    const e = await composeDigestEmail({ digest: d, tenantId: T, stockCount: 50, renderPdf: async (h) => (renders++, Buffer.from(noOps(h).length ? 'OPS' : 'OK')), log: () => {} });
    expect(renders).toBe(1);
    expect(e.attachments[0]).toMatchObject({ filename: 'prebell-digest-2026-11-02.pdf', content: Buffer.from('OK') });
    expect(noOps(e.html)).toEqual([]);
    expect(text(e.opsHtml)).toContain('BSE requests');
    const f = await composeDigestEmail({ digest: d, tenantId: T, stockCount: 50, renderPdf: async () => { throw new Error('x'); }, log: () => {} });
    expect(noOps(f.html)).toEqual([]);
    expect(text(f.opsHtml)).toContain('LLM spend');
  });
});

describe('one separate email per recipient + a [COPY] to SMTP_USER (D116)', () => {
  const env = { DIGEST_TO_ANALYST_BFSI_01: 'Asha Rao <a@x.test>, b@y.test, Dev <c@z.test>,' };
  const email: TenantEmail = { tenantId: T, stockCount: 50, subject: liveSubject('2026-11-02', 2), html: '<h2>A</h2>CLEAN', opsHtml: '<h2>A</h2>OPS-FOOTER' };
  const route = () => routeEmails({ emails: [email], live: true, smtpUser: SMTP_USER, env, log: () => {} });
  const noPersonal = (lines: string[]) => lines.every((l) => !/@|Asha|Rao|Dev\b/.test(l));

  it('3 addresses → 3 sends, each a single To, no cc/bcc, own greeting; then one [COPY] to SMTP_USER', () => {
    const r = route();
    expect(r.map((e) => e.to)).toEqual([['a@x.test'], ['b@y.test'], ['c@z.test'], [SMTP_USER]]);
    expect(r.every((e) => e.bcc.length === 0 && !('cc' in e))).toBe(true);
    expect(r.slice(0, 3).map((e) => e.subject)).toEqual(Array(3).fill('Prebell digest, Mon 2 Nov: 2 stocks worth a look'));
    expect(r[3]!.subject).toBe('[COPY analyst-bfsi-01] Prebell digest, Mon 2 Nov: 2 stocks worth a look');
    expect(r[0]!.html).toContain('Hi Asha Rao,');
    expect(r[1]!.html).not.toContain('Hi ');
    expect(r[2]!.html).toContain('Hi Dev,');
    expect(r.slice(0, 3).every((e) => e.html.includes('CLEAN') && !e.html.includes('OPS-FOOTER'))).toBe(true);
    expect(r[3]!.html).toContain('OPS-FOOTER');
    expect(r.filter((e) => e.to.includes(SMTP_USER))).toHaveLength(1);
    expect(new Set(r.map((e) => e.label))).toEqual(new Set(['DIGEST_TO_ANALYST_BFSI_01 (3 separate) + copy to SMTP_USER']));
    expect(noPersonal(r.map((e) => `${e.label} ${e.tag}`))).toBe(true);
  });

  it('logs each send by index only; one failing send does not stop the others; the digest row keeps the failure count', async () => {
    const logs: string[] = [];
    const repo = new MemoryDigestSendRepo();
    const sent: string[][] = [];
    const r = await sendDigestOnce({
      repo, forDate: '2026-11-02', emails: async () => route(), log: (m) => logs.push(m),
      send: async (_s, _h, e) => {
        if (e.to[0] === 'b@y.test') throw new Error('550 5.1.1 <b@y.test>: Recipient address rejected');
        sent.push(e.to);
        return { messageId: `m${sent.length}` };
      },
    });
    console.log(`D116 sends: ${logs.join(' | ')}`);
    expect(sent).toEqual([['a@x.test'], ['c@z.test'], [SMTP_USER]]);
    expect(r).toEqual({ sent: 3, failed: 1 });
    expect(logs).toEqual(expect.arrayContaining([
      'digest tenant=analyst-bfsi-01 recipient 1/3 sent messageId=m1',
      'digest tenant=analyst-bfsi-01 recipient 2/3 send failed: 550 5.1.1 <address>: Recipient address rejected',
      'digest tenant=analyst-bfsi-01 recipient 3/3 sent messageId=m2',
      'digest tenant=analyst-bfsi-01 copy sent messageId=m3',
    ]));
    expect(repo.failures.get('2026-11-02')).toBe(1);
    expect(repo.sentAt.has('2026-11-02')).toBe(true);
    expect(noPersonal(logs)).toBe(true);
  });

  it('every send failing releases the claim (nothing went out) and throws once', async () => {
    const repo = new MemoryDigestSendRepo();
    let calls = 0;
    await expect(sendDigestOnce({ repo, forDate: '2026-11-02', emails: async () => route(), log: () => {}, send: async () => { calls++; throw new Error('smtp down'); } })).rejects.toThrow('smtp down');
    expect(calls).toBe(4);
    expect(repo.sentAt.has('2026-11-02')).toBe(false);
  });
});

describe('plain labels + score display (D116, Step 1d; reading guide moved to the welcome pack, Milind 30 Oct)', async () => {
  const { SIGNAL_LABEL, signalLabel, scoreText } = await import('../src/digest/labels.ts');
  const SPEC_RULES = ['rev_accel', 'pat_surprise', 'margin_shift', 'debt_change', 'pe_rerating', 'promoter_change', 'cfo_divergence', 'nii_shift', 'asset_quality_shift',
    'guidance_up', 'guidance_down', 'tone_shift', 'capex_cycle', 'new_segment', 'auditor_flag', 'rpt_flag', 'mgmt_change', 'demand_inflection'];
  const q = (ruleId: string, text: string) => ({ ruleId, text });

  it('every spec §5 rule id has a label; an unknown id falls back to itself', () => {
    for (const r of SPEC_RULES) expect(SIGNAL_LABEL[r], r).toBeDefined();
    expect(signalLabel(q('new_rule_x', 'whatever'))).toBe('new_rule_x');
  });
  it('direction comes from the rule text our own quant rules write (sign of %, bps, pp)', () => {
    expect(signalLabel(q('pat_surprise', 'PAT (owners) +31.0 % YoY: ₹10 cr'))).toBe('Profit surprise up');
    expect(signalLabel(q('pat_surprise', 'PAT (owners) -22.5 % YoY: ₹10 cr'))).toBe('Profit surprise down');
    expect(signalLabel(q('margin_shift', 'EBITDA margin 21.0 % in the quarter to 2026-09-30: -250 bps QoQ, -300 bps YoY'))).toBe('Margin down');
    expect(signalLabel(q('rev_accel', 'Revenue +30.0 % YoY …, vs a trailing-4Q average of +12.0 % YoY (18.0 pp; XBRL'))).toBe('Revenue growth faster');
    expect(signalLabel(q('nii_shift', 'NII +4.0 % YoY …, vs +12.0 % YoY a quarter earlier (-8.0 pp; base'))).toBe('NII growth slower');
    expect(signalLabel(q('asset_quality_shift', 'GNPA 2.10 % (+30 bps QoQ), NNPA 0.60 % (+20 bps QoQ) in the quarter'))).toBe('Asset quality worse (GNPA/NNPA)');
    expect(signalLabel(q('asset_quality_shift', 'NNPA 0.40 % (-20 bps QoQ) in the quarter'))).toBe('Asset quality better (GNPA/NNPA)');
    expect(signalLabel(q('pat_surprise', 'no sign here'))).toBe('Profit surprise');
    expect(signalLabel(q('guidance_down', 'x'))).toBe('Guidance cut');
  });
  it('score "9.1 (bar 5)", one decimal', () => {
    expect(scoreText(9.06, 5)).toBe('9.1 (bar 5)');
    expect(scoreText(5, 5)).toBe('5.0 (bar 5)');
  });
  it('analyst HTML: no "How to read" box or score-guide line, plain labels, no known rule id, (numbers)/(text), 600 px', async () => {
    const dd = buildDigest({ forDate: '2026-11-02', now: NOW, footer, maxCards: 1, cardThreshold: 5, signals: [
      sig('AAA', 5), sig('AAA', 4, { ruleId: 'pat_surprise', kind: 'quant', page: null, quote: null, text: 'PAT (owners) +40.0 % YoY' }),
      sig('BBB', 5, { ruleId: 'tone_shift' }), sig('BBB', 4, { ruleId: 'asset_quality_shift', kind: 'quant', page: null, quote: null, text: 'GNPA 2.10 % (+30 bps QoQ) in the quarter' }),
    ] });
    expect(dd.overflow).toHaveLength(1);
    const full = await renderEmailHtml(dd, { audience: 'analyst', stocks: 50, bar: 5 });
    const short = await renderShortEmailHtml(dd, { audience: 'analyst', stocks: 50, bar: 5 });
    // Milind 30 Oct (S42b): the reading guide goes in a one-time welcome pack, not in the daily digest
    const fallback = (await composeDigestEmail({ digest: dd, tenantId: T, stockCount: 50, bar: 5, renderPdf: async () => { throw new Error('x'); }, log: () => {} })).html;
    for (const h of [full, short, printHtml(full), fallback]) {
      for (const w of ['How to read', 'Score guide', 'last page of the PDF', 'data-legend', 'Each card is a stock']) expect(h, w).not.toContain(w);
    }
    for (const h of [full, short]) {
      for (const r of SPEC_RULES) expect(text(h), r).not.toContain(r);
      expect(h).toMatch(/score 9\.0 \(bar 5\)/);
      expect(widthProblems(h)).toEqual([]);
    }
    expect(text(full)).toMatch(/Demand turning\s+\(text\)/);
    expect(text(full)).toMatch(/Profit surprise up\s+\(numbers\)/);
    expect(text(full)).toContain('Management tone shift'); // BBB: its card or its overflow row
  });
  it("Milind's copy: the same labels plus the rule id in brackets", async () => {
    const ops = await renderShortEmailHtml(d, { bar: 5 });
    expect(text(ops)).toContain('Demand turning (demand_inflection)');
  });
});
