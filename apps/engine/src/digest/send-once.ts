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
}

export async function sendDigestOnce<E extends { subject: string; html: string }>(o: {
  repo: DigestSendRepo;
  forDate: string;
  emails: () => Promise<E[]>;
  send: (subject: string, html: string, email: E) => Promise<unknown>;
  now?: () => Date;
  log?: (m: string) => void;
}): Promise<{ sent: number }> {
  const { now = () => new Date(), log = console.error } = o;
  if (!(await o.repo.claim(o.forDate, now()))) {
    log(`digest ${o.forDate}: already sent; not sending again`);
    return { sent: 0 };
  }
  let sent = 0;
  try {
    for (const e of await o.emails()) {
      await o.send(e.subject, e.html, e);
      sent++;
    }
  } catch (err) {
    if (sent === 0) await o.repo.release(o.forDate); // nothing went out: let a retry send; after a partial send, keep the claim
    throw err;
  }
  log(`digest ${o.forDate}: sent ${sent} email(s)`);
  return { sent };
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
}

export class MemoryDigestSendRepo implements DigestSendRepo {
  readonly sentAt = new Map<string, Date>();

  async claim(forDate: string, at: Date): Promise<boolean> {
    if (this.sentAt.has(forDate)) return false;
    this.sentAt.set(forDate, at);
    return true;
  }

  async release(forDate: string): Promise<void> {
    this.sentAt.delete(forDate);
  }
}
