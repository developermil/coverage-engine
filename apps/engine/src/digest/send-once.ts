import type { PrismaClient } from '@ce/db';

type Db = Pick<PrismaClient, 'digest'>;

/**
 * B-17 / I5: the digest email for an IST date goes out at most once. The `digest` row's `sent_email_at` is claimed with a
 * compare-and-set before sending (two workers cannot both win); a failed send releases the claim so a retry can send.
 */
export interface DigestSendRepo {
  /** True when this caller set sent_email_at for the date (it was null); false when it was already set. */
  claim(forDate: string, at: Date): Promise<boolean>;
  release(forDate: string): Promise<void>;
  /** D116: how many emails of the date failed to send (kept on the digest row's footer as `sendFailures`). */
  recordFailures(forDate: string, n: number): Promise<void>;
}

/** D116: an SMTP error may echo the address it refused; a log line never shows it. */
export const scrubAddresses = (m: string) => m.replace(/<?[^\s<>"',;:]+@[^\s<>"',;:]+>?/g, '<address>');

export async function sendDigestOnce<E extends { subject: string; html: string; tenantId?: string | null; tag?: string }>(o: {
  repo: DigestSendRepo;
  forDate: string;
  emails: () => Promise<E[]>;
  send: (subject: string, html: string, email: E) => Promise<{ messageId?: string } | void>;
  now?: () => Date;
  log?: (m: string) => void;
}): Promise<{ sent: number; failed: number }> {
  const { now = () => new Date(), log = console.error } = o;
  if (!(await o.repo.claim(o.forDate, now()))) {
    log(`digest ${o.forDate}: already sent; not sending again`);
    return { sent: 0, failed: 0 };
  }
  let sent = 0;
  let failed = 0;
  let first: unknown;
  try {
    // D116: one failing recipient does not stop the others; each send is logged by its tag (index), never an address or name
    for (const e of await o.emails()) {
      const who = `digest tenant=${e.tenantId ?? '-'} ${e.tag ?? 'email'}`;
      try {
        const r = await o.send(e.subject, e.html, e);
        sent++;
        log(`${who} sent messageId=${r?.messageId ?? '-'}`);
      } catch (err) {
        failed++;
        first ??= err;
        log(`${who} send failed: ${scrubAddresses(err instanceof Error ? err.message : String(err))}`);
      }
    }
  } catch (err) {
    first ??= err;
  }
  if (sent === 0 && first !== undefined) {
    await o.repo.release(o.forDate); // nothing went out: let a retry send; after a partial send, keep the claim
    throw first;
  }
  if (failed) await o.repo.recordFailures(o.forDate, failed);
  log(`digest ${o.forDate}: sent ${sent} email(s)${failed ? `, ${failed} failed (not retried)` : ''}`);
  return { sent, failed };
}

const day = (d: string) => new Date(`${d}T00:00:00Z`);

export class PrismaDigestSendRepo implements DigestSendRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async claim(forDate: string, at: Date): Promise<boolean> {
    await this.db.digest.createMany({ data: [{ forDate: day(forDate) }], skipDuplicates: true }); // ON CONFLICT DO NOTHING: concurrent claims race here
    const r = await this.db.digest.updateMany({ where: { forDate: day(forDate), sentEmailAt: null }, data: { sentEmailAt: at } });
    return r.count === 1;
  }

  async release(forDate: string): Promise<void> {
    await this.db.digest.updateMany({ where: { forDate: day(forDate) }, data: { sentEmailAt: null } });
  }

  async recordFailures(forDate: string, n: number): Promise<void> {
    const row = await this.db.digest.findUnique({ where: { forDate: day(forDate) }, select: { footer: true } });
    const footer = row?.footer && typeof row.footer === 'object' && !Array.isArray(row.footer) ? row.footer : {};
    await this.db.digest.updateMany({ where: { forDate: day(forDate) }, data: { footer: { ...footer, sendFailures: n } } });
  }
}

export class MemoryDigestSendRepo implements DigestSendRepo {
  readonly sentAt = new Map<string, Date>();
  readonly failures = new Map<string, number>();

  async claim(forDate: string, at: Date): Promise<boolean> {
    if (this.sentAt.has(forDate)) return false;
    this.sentAt.set(forDate, at);
    return true;
  }

  async release(forDate: string): Promise<void> {
    this.sentAt.delete(forDate);
  }

  async recordFailures(forDate: string, n: number): Promise<void> {
    this.failures.set(forDate, n);
  }
}
