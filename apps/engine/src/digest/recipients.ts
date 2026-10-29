import type { EmailAttachment } from './email.ts';

/**
 * D96 (refines D8): who gets each tenant's digest. Addresses are personal data: they live only in .env
 * (`DIGEST_TO_<TENANT_ID_UPPER_SNAKE>`, comma-separated allowed), never in a committed file, and never in a log line.
 *   delivery.live false (default) → every tenant's digest goes to SMTP_USER only, subject prefixed `[SHADOW <tenant id>]`.
 *   delivery.live true            → each tenant goes to its DIGEST_TO_* address, SMTP_USER gets a BCC copy; a tenant without
 *                                   an address is skipped (one line), never sent to SMTP_USER instead.
 * A tenant with 0 stocks sends nothing (one line). The single digest without synced tenants (tenantId null) goes to SMTP_USER.
 */
export interface TenantEmail {
  tenantId: string | null;
  stockCount: number;
  subject: string;
  html: string;
  attachments?: EmailAttachment[]; // D111: the digest PDF
}

export interface RoutedEmail {
  tenantId: string | null;
  to: string[];
  bcc: string[];
  /** What a log line or preview may print instead of an address. */
  label: string;
  subject: string;
  html: string;
  attachments?: EmailAttachment[];
}

export const recipientEnvKey = (tenantId: string) => `DIGEST_TO_${tenantId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

export function recipientsOf(tenantId: string, env: Record<string, string | undefined>): string[] {
  return (env[recipientEnvKey(tenantId)] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

const att = (e: TenantEmail) => (e.attachments ? { attachments: e.attachments } : {});

export function routeEmails(o: {
  emails: TenantEmail[];
  live: boolean;
  smtpUser: string;
  env?: Record<string, string | undefined>;
  log?: (m: string) => void;
}): RoutedEmail[] {
  const { env = process.env, log = console.error } = o;
  const out: RoutedEmail[] = [];
  for (const e of o.emails) {
    if (e.tenantId === null) {
      out.push({ tenantId: null, to: [o.smtpUser], bcc: [], label: 'SMTP_USER', subject: e.subject, html: e.html, ...att(e) });
      continue;
    }
    if (e.stockCount === 0) {
      log(`digest tenant=${e.tenantId}: 0 stocks in its watchlist; nothing sent`);
      continue;
    }
    if (!o.live) {
      out.push({ tenantId: e.tenantId, to: [o.smtpUser], bcc: [], label: 'SMTP_USER', subject: `[SHADOW ${e.tenantId}] ${e.subject}`, html: e.html, ...att(e) });
      continue;
    }
    const to = recipientsOf(e.tenantId, env);
    if (!to.length) {
      log(`digest tenant=${e.tenantId}: ${recipientEnvKey(e.tenantId)} not set in .env; skipped (live delivery)`);
      continue;
    }
    out.push({ tenantId: e.tenantId, to, bcc: [o.smtpUser], label: `${recipientEnvKey(e.tenantId)} (${to.length}) + BCC SMTP_USER`, subject: e.subject, html: e.html, ...att(e) });
  }
  return out;
}

/**
 * What one digest build does. `--routing` (D96 (5)) is a dry check: no scenario call (0 LLM) and no file written,
 * so it is safe on any machine at any time; scenarios and files are left to the real digest.
 */
export function digestSteps(o: { routing: boolean; noScenarios: boolean; cards: number; hasKey: boolean }): { scenarios: boolean; note: string | null; writeFiles: boolean } {
  const writeFiles = !o.routing;
  if (o.routing) return { scenarios: false, note: 'off (--routing, dry check)', writeFiles };
  if (!o.cards) return { scenarios: false, note: 'no cards', writeFiles };
  if (o.noScenarios) return { scenarios: false, note: 'off (--no-scenarios)', writeFiles };
  if (!o.hasKey) return { scenarios: false, note: 'skipped (no ANTHROPIC_API_KEY in .env); cards say "not generated"', writeFiles };
  return { scenarios: true, note: null, writeFiles };
}
