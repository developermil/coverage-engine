import { digestDay, type EmailAttachment } from './email.ts';

/**
 * D96 (refines D8): who gets each tenant's digest. Addresses are personal data: they live only in .env
 * (`DIGEST_TO_<TENANT_ID_UPPER_SNAKE>`, comma-separated), never in a committed file, and never in a log line.
 *   delivery.live false (default) → every tenant's digest goes to SMTP_USER only, subject prefixed `[SHADOW <tenant id>]`.
 *   delivery.live true            → D116: one email per DIGEST_TO_* entry (To = that address only, no Cc/Bcc, its own
 *                                   "Hi <Name>," when the entry is `Name <addr>`), then one `[COPY <tenant id>]` email to
 *                                   SMTP_USER with the ops footer; a tenant without an address is skipped (one line), never
 *                                   sent to SMTP_USER instead.
 * A tenant with 0 stocks sends nothing (one line). The single digest without synced tenants (tenantId null) goes to SMTP_USER.
 */
export interface TenantEmail {
  tenantId: string | null;
  stockCount: number;
  /** D116: the analyst-facing subject (no tenant id). */
  subject: string;
  /** What the analyst reads (D116: no ops rows). */
  html: string;
  /** D116: Milind's version (shadow, [COPY]) with the full ops footer; `html` when absent. */
  opsHtml?: string;
  attachments?: EmailAttachment[]; // D111: the digest PDF
}

export interface RoutedEmail {
  tenantId: string | null;
  to: string[];
  bcc: string[];
  /** What a log line or preview may print instead of an address (the same for every email of a tenant). */
  label: string;
  /** D116: names this one email in a send log line: `recipient 2/3`, `copy`, `shadow`, `all`. Never an address or name. */
  tag: string;
  subject: string;
  html: string;
  attachments?: EmailAttachment[];
}

export const recipientEnvKey = (tenantId: string) => `DIGEST_TO_${tenantId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

export interface Recipient {
  name: string | null;
  addr: string;
}

/** D116: `Name <addr>` or a bare `addr`, comma-separated; spaces, quotes around the name and a trailing comma are fine. */
export function parseRecipients(raw: string): Recipient[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = /^(.*?)\s*<\s*([^<>\s]+)\s*>$/.exec(s);
    return m ? { name: m[1]!.trim().replace(/^"(.*)"$/, '$1').trim() || null, addr: m[2]! } : { name: null, addr: s };
  });
}

export const recipientList = (tenantId: string, env: Record<string, string | undefined>) => parseRecipients(env[recipientEnvKey(tenantId)] ?? '');

export function recipientsOf(tenantId: string, env: Record<string, string | undefined>): string[] {
  return recipientList(tenantId, env).map((r) => r.addr);
}

/** D116: "Prebell digest, Mon 2 Nov: 6 stocks worth a look"; no tenant id. */
export function liveSubject(forDate: string, cards: number): string {
  const what = cards === 0 ? 'nothing cleared the bar today' : `${cards} stock${cards === 1 ? '' : 's'} worth a look`;
  return `Prebell digest, ${digestDay(forDate)}: ${what}`;
}

const ENTITY: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ENTITY[c]!);

/** D116: "Hi <Name>," as the first line of the email body (before the heading); a bare address gets no greeting. */
export function withGreeting(html: string, name: string | null): string {
  if (!name) return html;
  return html.replace(/<h2\b/i, `<p style="font-size:14px;margin:8px 0 0">Hi ${escapeHtml(name)},</p><h2`);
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
    const ops = e.opsHtml ?? e.html;
    if (e.tenantId === null) {
      out.push({ tenantId: null, to: [o.smtpUser], bcc: [], label: 'SMTP_USER', tag: 'all', subject: e.subject, html: ops, ...att(e) });
      continue;
    }
    if (e.stockCount === 0) {
      log(`digest tenant=${e.tenantId}: 0 stocks in its watchlist; nothing sent`);
      continue;
    }
    if (!o.live) {
      out.push({ tenantId: e.tenantId, to: [o.smtpUser], bcc: [], label: 'SMTP_USER', tag: 'shadow', subject: `[SHADOW ${e.tenantId}] ${e.subject}`, html: ops, ...att(e) });
      continue;
    }
    const rcpts = recipientList(e.tenantId, env);
    if (!rcpts.length) {
      log(`digest tenant=${e.tenantId}: ${recipientEnvKey(e.tenantId)} not set in .env; skipped (live delivery)`);
      continue;
    }
    const label = `${recipientEnvKey(e.tenantId)} (${rcpts.length} separate) + copy to SMTP_USER`;
    rcpts.forEach((r, k) => out.push({ tenantId: e.tenantId, to: [r.addr], bcc: [], label, tag: `recipient ${k + 1}/${rcpts.length}`, subject: e.subject, html: withGreeting(e.html, r.name), ...att(e) }));
    out.push({ tenantId: e.tenantId, to: [o.smtpUser], bcc: [], label, tag: 'copy', subject: `[COPY ${e.tenantId}] ${e.subject}`, html: ops, ...att(e) });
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
