import { describe, expect, it } from 'vitest';
import { type DoctorData, MemoryDoctorRepo, runDoctor } from '../src/stages/doctor.ts';

const NOW = new Date('2026-10-25T02:00:00Z'); // 07:30 IST
const H = 3_600_000;
const PAGES = ['Outcome of Board Meeting', 'We expect demand to recover gradually in rural markets, supported by good monsoon.'];
const QUOTE = 'We expect demand to recover gradually in rural markets, supported by good monsoon.';

/** A database where every invariant holds. */
function clean(): DoctorData {
  return {
    documents: [
      { id: 1, docType: 'RESULTS', status: 'analysed', discoveredAt: new Date(NOW.getTime() - 48 * H), needsOcr: false },
      { id: 2, docType: 'OTHER', status: 'discovered', discoveredAt: new Date(NOW.getTime() - 48 * H), needsOcr: false }, // OTHER is never fetched
      { id: 3, docType: 'RESULTS', status: 'extracted', discoveredAt: new Date(NOW.getTime() - 48 * H), needsOcr: true }, // footer lists it (D22)
      { id: 4, docType: 'TRANSCRIPT', status: 'discovered', discoveredAt: new Date(NOW.getTime() - 2 * H), needsOcr: false }, // < 24 h old
      { id: 5, docType: 'RESULTS', status: 'failed', discoveredAt: new Date(NOW.getTime() - 72 * H), needsOcr: false },
    ],
    analyses: [{ id: 1, docSha256: 'aa', promptId: 'results_summary', promptVersion: 2, model: 'claude-sonnet-5-5', scope: 'core' }],
    signals: [
      { id: 1, stockId: 1, kind: 'qual', severity: 3, payload: {}, evidence: { doc_id: 1, page: 2, quote: QUOTE } },
      { id: 2, stockId: 1, kind: 'quant', severity: 4, payload: { periodEnd: '2026-09-30' }, evidence: { doc_id: 1, page: null, quote: null } },
    ],
    metrics: [{ stockId: 1, periodEnd: new Date('2026-09-30T00:00:00Z'), method: 'xbrl' }],
    spend: [{ date: '2026-10-24', costInr: 150 }],
    digests: [{ forDate: '2026-10-24', sentEmailAt: new Date(NOW.getTime() - 24 * H) }],
  };
}
const caps = { budget_inr_daily: 200, budget_inr_backfill: 200 };
const doctor = (data: DoctorData) => runDoctor({ repo: new MemoryDoctorRepo(data, new Map([[1, PAGES]])), now: NOW, caps });

describe('ce doctor (B-18, invariants I1–I7)', () => {
  it('a clean database passes all 7 checks and exits 0', async () => {
    const r = await doctor(clean());
    expect(r.checks.map((c) => [c.id, c.ok])).toEqual([['I1', true], ['I2', true], ['I3', true], ['I4', true], ['I5', true], ['I6', true], ['I7', true]]);
    expect(r.exitCode).toBe(0);
  });

  const seeded: [string, string, (d: DoctorData) => void, RegExp][] = [
    ['I1', 'a RESULTS document still `fetched` 25 h after discovery', (d) => d.documents.push({ id: 9, docType: 'RESULTS', status: 'fetched', discoveredAt: new Date(NOW.getTime() - 25 * H), needsOcr: false }), /document 9 \(RESULTS\) fetched/],
    ['I2', 'an analysis row without a model', (d) => d.analyses.push({ id: 7, docSha256: 'bb', promptId: 'results_summary', promptVersion: 2, model: null, scope: 'core' }), /analysis 7/],
    ['I3', 'a qual signal whose quote is not on its page', (d) => d.signals.push({ id: 8, stockId: 1, kind: 'qual', severity: 4, payload: {}, evidence: { doc_id: 1, page: 2, quote: 'We raise our margin guidance to 25% for the full year.' } }), /signal 8/],
    ['I4', 'a day whose LLM spend is over the cap', (d) => d.spend.push({ date: '2026-10-23', costInr: 200.5 }), /2026-10-23: ₹200.50 > ₹200/],
    ['I4', 'a day over the cap recorded with its spend', (d) => d.spend.push({ date: '2026-10-27', costInr: 2300.5, capInr: 2300 }), /2026-10-27: ₹2300.50 > ₹2300 \(cap recorded\)/],
    ['I5', 'two digests for one date', (d) => d.digests.push({ forDate: '2026-10-24', sentEmailAt: NOW }), /2026-10-24: 2 digests/],
    ['I6', 'a quant signal with no XBRL/computed metric behind it', (d) => d.signals.push({ id: 6, stockId: 2, kind: 'quant', severity: 4, payload: { periodEnd: '2026-09-30' }, evidence: null }), /signal 6/],
    ['I7', 'one file analysed twice with the same prompt version + model', (d) => d.analyses.push({ id: 8, docSha256: 'aa', promptId: 'results_summary', promptVersion: 2, model: 'claude-sonnet-5-5', scope: 'core' }), /aa results_summary@2 claude-sonnet-5-5: 2 rows/],
  ];
  for (const [id, what, seed, detail] of seeded) {
    it(`${id}: ${what} → exit non-zero, naming ${id}`, async () => {
      const data = clean();
      seed(data);
      const r = await doctor(data);
      expect(r.exitCode).not.toBe(0);
      expect(r.checks.filter((c) => !c.ok).map((c) => c.id)).toEqual([id]);
      expect(r.lines.find((l) => l.startsWith(`${id} FAIL`))).toMatch(detail);
    });
  }

  it('I1 ignores doc types no shipped prompt applies to (D48), e.g. CONCALL_AUDIO before B-22', async () => {
    const data = clean();
    data.documents.push({ id: 9, docType: 'CONCALL_AUDIO', status: 'discovered', discoveredAt: new Date(NOW.getTime() - 48 * H), needsOcr: false });
    const analysedDocTypes = new Set(['RESULTS', 'TRANSCRIPT', 'INVESTOR_PPT']);
    const r = await runDoctor({ repo: new MemoryDoctorRepo(data, new Map([[1, PAGES]])), now: NOW, caps, analysedDocTypes });
    expect(r.checks.find((c) => c.id === 'I1')).toMatchObject({ ok: true });
    data.documents.push({ id: 10, docType: 'TRANSCRIPT', status: 'fetched', discoveredAt: new Date(NOW.getTime() - 48 * H), needsOcr: false });
    const r2 = await runDoctor({ repo: new MemoryDoctorRepo(data, new Map([[1, PAGES]])), now: NOW, caps, analysedDocTypes });
    expect(r2.lines.find((l) => l.startsWith('I1 FAIL'))).toMatch(/^I1 FAIL \(1\): document 10 \(TRANSCRIPT\)/);
  });

  it('I1 leaves out a linked copy (dup_of_id set, B-19): fetch never downloads it', async () => {
    const data = clean();
    data.documents.push({ id: 11, docType: 'RESULTS', status: 'discovered', discoveredAt: new Date(NOW.getTime() - 48 * H), needsOcr: false, dupOfId: 1 });
    expect((await doctor(data)).checks.find((c) => c.id === 'I1')).toMatchObject({ ok: true });
  });

  it('I1 leaves out a link letter whose transcript was fetched (B-11b): its transcript is analysed instead', async () => {
    const data = clean();
    data.documents.push({ id: 12, docType: 'TRANSCRIPT', status: 'extracted', discoveredAt: new Date(NOW.getTime() - 48 * H), needsOcr: false, linkStatus: 'fetched' });
    expect((await doctor(data)).checks.find((c) => c.id === 'I1')).toMatchObject({ ok: true });
  });

  it('reports keys as set / not set without printing them, and today\'s spend vs the cap', async () => {
    const r = await runDoctor({ repo: new MemoryDoctorRepo(clean(), new Map([[1, PAGES]])), now: NOW, caps, env: { ANTHROPIC_API_KEY: 'sk-ant-secret', SMTP_USER: '' } });
    expect(r.lines).toContain('keys: ANTHROPIC_API_KEY set; SMTP_USER not set; SMTP_PASS not set');
    expect(r.lines.join('\n')).not.toContain('sk-ant-secret');
    expect(r.lines).toContain('budget: 2026-10-25 IST spend ₹0.00 of ₹200');
  });
});

describe('doctor: the BSE pause (D113) is INFO, never a FAIL', () => {
  it('paused: one INFO line with since / until and the reason; exit 0', async () => {
    const bse = { date: '2026-10-25', api: 2, www: 1, blockedAt: new Date('2026-10-25T00:00:19Z'), blockedBy: 'sweep 05:30', pauseReason: 'no response' as const };
    const r = await runDoctor({ repo: new MemoryDoctorRepo(clean(), new Map([[1, PAGES]])), now: NOW, caps, bse });
    expect(r.lines).toContain('INFO BSE paused since 2026-10-25 05:30 IST (no response); BSE paused until 2026-10-26 00:00 IST: no response at 05:30:19 IST (sweep 05:30)');
    expect(r.exitCode).toBe(0);
    const open = await runDoctor({ repo: new MemoryDoctorRepo(clean(), new Map([[1, PAGES]])), now: NOW, caps, bse: { ...bse, blockedAt: null, blockedBy: null, pauseReason: null } });
    expect(open.lines).toContain('INFO BSE not paused (2026-10-25 IST: api 2, www 1)');
  });
});

describe('doctor I4 compares each day with the cap in force that day (session 28)', () => {
  it('a backfill day under its recorded cap passes; a day with no recorded cap is held to the daily cap', async () => {
    const ok = clean();
    ok.spend.push({ date: '2026-10-27', costInr: 1256.08, capInr: 2300 });
    expect((await doctor(ok)).checks.find((c) => c.id === 'I4')!.ok).toBe(true);
    const old = clean();
    old.spend.push({ date: '2026-10-26', costInr: 250 });
    const r = await doctor(old);
    expect(r.checks.find((c) => c.id === 'I4')!.problems).toEqual(['2026-10-26: ₹250.00 > ₹200 (daily cap; no cap recorded)']);
  });
});

