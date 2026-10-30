import { describe, expect, it } from 'vitest';
import { digestSteps, recipientEnvKey, routeEmails, type TenantEmail } from '../src/digest/recipients.ts';
import { MemoryDigestSendRepo, sendDigestOnce } from '../src/digest/send-once.ts';
import { MemoryDoctorRepo, runDoctor } from '../src/stages/doctor.ts';

const SMTP_USER = 'owner@example.test';
const ANALYST = 'analyst@example.test';
const SECOND = 'desk@example.test';
const env = { DIGEST_TO_ANALYST_BFSI_01: ` ${ANALYST}, ${SECOND} ` };
const emails: TenantEmail[] = [
  { tenantId: 'analyst-bfsi-01', stockCount: 52, subject: 'Prebell digest, Wed 28 Oct: 20 stocks worth a look', html: '<p>a</p>' },
  { tenantId: 'milind', stockCount: 0, subject: 'Prebell digest, Wed 28 Oct: nothing cleared the bar today', html: '<p>m</p>' },
];
const route = (live: boolean, e: Record<string, string> = env, list = emails) => {
  const logs: string[] = [];
  return { routed: routeEmails({ emails: list, live, smtpUser: SMTP_USER, env: e, log: (m) => logs.push(m) }), logs };
};
const noAddress = (lines: string[]) => lines.every((l) => !/@/.test(l));

describe('digest recipients (D96)', () => {
  it('maps a tenant id to its .env key', () => {
    expect(recipientEnvKey('analyst-bfsi-01')).toBe('DIGEST_TO_ANALYST_BFSI_01');
  });

  it('shadow (live=false): every tenant goes to SMTP_USER only, subject prefixed [SHADOW <tenant id>]', () => {
    const { routed, logs } = route(false);
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({ to: [SMTP_USER], bcc: [], label: 'SMTP_USER', subject: '[SHADOW analyst-bfsi-01] Prebell digest, Wed 28 Oct: 20 stocks worth a look' });
    expect(routed.flatMap((r) => [...r.to, ...r.bcc])).not.toContain(ANALYST);
    expect(noAddress(logs)).toBe(true);
  });

  it('live (D116): one email per DIGEST_TO_* address, no BCC, no prefix; then a [COPY] to SMTP_USER', () => {
    const { routed } = route(true);
    expect(routed).toEqual([
      expect.objectContaining({ tenantId: 'analyst-bfsi-01', to: [ANALYST], bcc: [], subject: emails[0]!.subject }),
      expect.objectContaining({ tenantId: 'analyst-bfsi-01', to: [SECOND], bcc: [], subject: emails[0]!.subject }),
      expect.objectContaining({ tenantId: 'analyst-bfsi-01', to: [SMTP_USER], bcc: [], subject: `[COPY analyst-bfsi-01] ${emails[0]!.subject}` }),
    ]);
    expect(routed[0]!.label).toBe('DIGEST_TO_ANALYST_BFSI_01 (2 separate) + copy to SMTP_USER');
  });

  it('live with no address: the tenant is skipped with one line and never sent to SMTP_USER', () => {
    const { routed, logs } = route(true, {});
    expect(routed).toEqual([]);
    expect(logs.filter((l) => l.includes('analyst-bfsi-01'))).toEqual(['digest tenant=analyst-bfsi-01: DIGEST_TO_ANALYST_BFSI_01 not set in .env; skipped (live delivery)']);
  });

  it('a tenant with 0 stocks sends nothing and logs one line, in both modes', () => {
    for (const live of [false, true]) {
      const { routed, logs } = route(live);
      expect(routed.map((r) => r.tenantId)).not.toContain('milind');
      expect(logs.filter((l) => l.includes('milind'))).toEqual(['digest tenant=milind: 0 stocks in its watchlist; nothing sent']);
    }
  });

  it('no address appears in any log line of a full send (shadow and live)', async () => {
    for (const live of [false, true]) {
      const logs: string[] = [];
      const sent: { to: string[]; bcc: string[] }[] = [];
      const log = (m: string) => logs.push(m);
      await sendDigestOnce({
        repo: new MemoryDigestSendRepo(),
        forDate: '2026-10-28',
        emails: async () => routeEmails({ emails, live, smtpUser: SMTP_USER, env, log }),
        send: async (_s, _h, e) => void sent.push({ to: e.to, bcc: e.bcc }),
        log,
      });
      expect(sent).toHaveLength(live ? 3 : 1);
      expect(logs.length).toBeGreaterThan(0);
      expect(noAddress(logs)).toBe(true);
    }
  });

  it('ce doctor: with live=true every tenant with stocks needs a DIGEST_TO_*; prints set/not set only', async () => {
    const repo = new MemoryDoctorRepo({ documents: [], analyses: [], signals: [], metrics: [], spend: [], digests: [] });
    const caps = { budget_inr_daily: 200, budget_inr_backfill: 200 };
    const tenants = [{ id: 'analyst-bfsi-01', stockCount: 52 }, { id: 'milind', stockCount: 0 }];
    const run = (live: boolean, e: Record<string, string>) => runDoctor({ repo, now: new Date('2026-10-28T02:00:00Z'), caps, env: e, delivery: { live, tenants } });

    const missing = await run(true, {});
    expect(missing.exitCode).toBe(1);
    expect(missing.lines).toContain('DELIVERY FAIL (1): live=true; DIGEST_TO_ANALYST_BFSI_01 not set');

    const ok = await run(true, env);
    expect(ok.exitCode).toBe(0);
    expect(ok.lines).toContain('DELIVERY PASS');
    expect(ok.lines).toContain('delivery: live; DIGEST_TO_ANALYST_BFSI_01 set; milind 0 stocks (nothing sent)');

    const shadow = await run(false, {});
    expect(shadow.exitCode).toBe(0);
    expect(shadow.lines).toContain('delivery: shadow (all to SMTP_USER); DIGEST_TO_ANALYST_BFSI_01 not set; milind 0 stocks (nothing sent)');
    expect(noAddress([...missing.lines, ...ok.lines, ...shadow.lines])).toBe(true);
  });
});

describe('ce digest --routing is a dry check (session-31 step 2)', () => {
  it('never runs the scenario writer (0 LLM calls) and writes no file, with a key and cards', () => {
    expect(digestSteps({ routing: true, noScenarios: false, cards: 20, hasKey: true })).toEqual({ scenarios: false, note: 'off (--routing, dry check)', writeFiles: false });
  });
  it('the normal digest still runs scenarios and writes; --no-scenarios is unchanged', () => {
    expect(digestSteps({ routing: false, noScenarios: false, cards: 20, hasKey: true })).toEqual({ scenarios: true, note: null, writeFiles: true });
    expect(digestSteps({ routing: false, noScenarios: true, cards: 20, hasKey: true })).toEqual({ scenarios: false, note: 'off (--no-scenarios)', writeFiles: true });
    expect(digestSteps({ routing: false, noScenarios: false, cards: 0, hasKey: true })).toEqual({ scenarios: false, note: 'no cards', writeFiles: true });
    expect(digestSteps({ routing: false, noScenarios: false, cards: 3, hasKey: false })).toEqual({ scenarios: false, note: 'skipped (no ANTHROPIC_API_KEY in .env); cards say "not generated"', writeFiles: true });
  });
});

describe('D108: DELIVERY_LIVE in .env overrides delivery.live (no rebuild to go live)', async () => {
  const { loadDeliverySettings } = await import('../src/config/settings.ts');
  it('unset: the settings.yaml value (false, shadow)', () => {
    expect(loadDeliverySettings(undefined, {})).toEqual({ live: false, from: 'settings.yaml' });
  });
  it('true / false (any case, spaces trimmed) win over the yaml', () => {
    expect(loadDeliverySettings(undefined, { DELIVERY_LIVE: ' TRUE ' })).toEqual({ live: true, from: 'DELIVERY_LIVE' });
    expect(loadDeliverySettings(undefined, { DELIVERY_LIVE: 'false' })).toEqual({ live: false, from: 'DELIVERY_LIVE' });
  });
  it('anything else is refused (a typo never sends live by accident, nor silently stays shadow)', () => {
    expect(() => loadDeliverySettings(undefined, { DELIVERY_LIVE: 'yes' })).toThrow(/DELIVERY_LIVE must be true or false/);
  });
  it('doctor names where the mode came from', async () => {
    const repo = new MemoryDoctorRepo({ documents: [], analyses: [], signals: [], metrics: [], spend: [], digests: [] });
    const r = await runDoctor({ repo, now: new Date('2026-10-28T02:00:00Z'), caps: { budget_inr_daily: 200, budget_inr_backfill: 200 }, env: {}, delivery: { live: true, from: 'DELIVERY_LIVE', tenants: [{ id: 'milind', stockCount: 0 }] } });
    expect(r.lines).toContain('delivery: live (DELIVERY_LIVE in .env); milind 0 stocks (nothing sent)');
  });
});
