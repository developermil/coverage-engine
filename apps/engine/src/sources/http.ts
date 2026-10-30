import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string, message: string) {
    super(message);
    this.status = status;
    this.url = url;
  }
}

/** A 3xx answer, thrown only when the client does not follow redirects itself (`redirects: 'manual'`). */
export class RedirectError extends HttpError {
  readonly location: string; // as sent; may be relative

  constructor(status: number, url: string, location: string) {
    super(status, url, `HTTP ${status} from ${url} to ${location}`);
    this.location = location;
  }
}

/** The exchange's CDN refused us (e.g. Akamai "Access Denied"). Retried only after a host cool-down (see `cooldown`). */
export class SourceBlockedError extends HttpError {
  readonly ref: string | undefined; // Akamai reference id, when the page carries one

  constructor(status: number, url: string, message: string, ref?: string) {
    super(status, url, message);
    this.ref = ref;
  }
}

/** The host used up its cool-downs for this run; the request was not sent. `ref` is the Akamai ref of the last block. */
/** A request over the run's cap for its host (PoliteClientOptions.maxRequests); nothing was sent. */
export class RequestCapError extends Error {
  readonly host: string;
  constructor(host: string, cap: number) {
    super(`${host}: run cap of ${cap} requests reached; not sent`);
    this.name = 'RequestCapError';
    this.host = host;
  }
}

export class SourceCoolingError extends Error {
  readonly host: string;
  readonly ref: string | undefined;

  constructor(host: string, ref: string | undefined, message: string) {
    super(message);
    this.host = host;
    this.ref = ref;
  }
}

/**
 * D66 `--no-cooldown`: one per capped live run, shared by all its clients. The first 403 on any of them is thrown at once
 * (no cool-down, no retry) and every later request of the run fails fast, unsent.
 */
export class BlockStop {
  blocked: SourceBlockedError | undefined;
}

/** PoliteClient options for a capped run: no D25 cool-down; the first 403 stops the run. */
export const noCooldown = (stop: BlockStop): Partial<PoliteClientOptions> => ({ cooldown: { hosts: [], ms: 0, maxPerRun: 0 }, stop });

/** D92: asked before each send to one of `hosts` (throws a RequestCapError when refused: not sent), told the status after (0 = none). */
export interface RequestLedger {
  hosts: string[];
  reserve(host: string, url: string): Promise<number>;
  settle(id: number, status: number): Promise<void>;
}

export interface PoliteClientOptions {
  userAgent: string;
  minIntervalMs: number; // 2000 = 0.5 req/s
  /** Stricter spacing for some hosts (host -> ms); the global minIntervalMs still applies between all requests. */
  hostIntervalMs?: Record<string, number>;
  retries: number;
  backoffMs: number; // doubles per retry; Retry-After wins when larger
  fetch?: typeof fetch;
  /** Used only after fetch rejects a response with a folded header (see isFoldedHeaderError). */
  lenientFetch?: (url: string, init: { headers: Record<string, string> }) => Promise<Response>;
  /**
   * A 403 from one of these hosts pauses the host for `ms`, then the same request is retried once; a second 403 fails it
   * and starts another cool-down. After `maxPerRun` cool-downs (one client = one job run) the host fails fast.
   */
  cooldown?: { hosts: string[]; ms: number; maxPerRun: number };
  /** D66: shared run stop (see BlockStop). */
  stop?: BlockStop;
  /** Per-run cap per host (host -> requests, retries included): a request over it is not sent (RequestCapError). */
  maxRequests?: Record<string, number>;
  /** D92: a cap per host and IST day shared by every client and job (BSE budget); a refused request is not sent. */
  ledger?: RequestLedger;
  /** D113: a request to one of these hosts that gets no response (reset, timeout) is not retried. */
  noRetryHosts?: string[];
  /** Keep the cookies responses set (name=value only) and send them back on this client's later requests (NSE warm-up, D25). */
  cookies?: boolean;
  /** 'manual' = a 3xx is not followed but thrown as a RedirectError, so the caller counts and checks each hop (D61). */
  redirects?: 'follow' | 'manual';
  log?: (msg: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
/** Ledger status of an answer fetch could not parse (folded header): it is re-sent leniently, so it is not a no-response (0). */
const FOLDED = -1;

// Some BSE responses use obsolete header line folding, which Node's fetch rejects with this parser error.
const isFoldedHeaderError = (err: unknown) =>
  err instanceof Error && /Unexpected whitespace after header value/.test(String((err.cause as Error | undefined)?.message));

/** node:http(s) GET with insecureHTTPParser, which accepts folded headers. Same headers; no redirects. */
export function lenientFetch(url: string, init: { headers: Record<string, string> }): Promise<Response> {
  const get = url.startsWith('https:') ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    get(url, { headers: init.headers, insecureHTTPParser: true }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') headers.set(k, v);
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0, headers }));
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * One client per source. Requests are serialised per host (one queue each, so a cooling host does not hold up the others)
 * and every request of the source, retries included, is spaced ≥ minIntervalMs from the previous one.
 */
/** Per-request options. `cooldown: false` = a 403 fails at once, without pausing the host (NSE's first contact, D25). */
export interface GetOptions {
  cooldown?: boolean;
}

export class PoliteClient {
  private readonly opts: Required<Omit<PoliteClientOptions, 'stop' | 'ledger'>>;
  private readonly stop: BlockStop | undefined;
  private readonly ledger: RequestLedger | undefined;
  private readonly queues = new Map<string, Promise<unknown>>();
  private lastAt = -Infinity; // the latest send slot handed out, across hosts
  private readonly hostLastAt = new Map<string, number>();
  private readonly cooling = new Map<string, { until: number; n: number; ref: string | undefined }>();
  private cooldowns = 0;
  private readonly exhausted = new Map<string, string | undefined>(); // host → ref of the 403 that found no cool-down left
  private readonly sent = new Map<string, number>(); // host → requests actually sent, retries included
  private readonly jar = new Map<string, { value: string; expiresAt: number | null }>(); // cookie name → value (only when opts.cookies)

  constructor({ stop, ledger, ...opts }: PoliteClientOptions) {
    this.stop = stop;
    this.ledger = ledger;
    this.opts = {
      fetch: (input, init) => fetch(input, init),
      lenientFetch,
      cooldown: { hosts: [], ms: 0, maxPerRun: 0 },
      cookies: false,
      redirects: 'follow',
      log: (msg) => console.error(msg),
      hostIntervalMs: {},
      maxRequests: {},
      noRetryHosts: [],
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...opts,
    };
  }

  get(url: string, headers: Record<string, string> = {}, opts: GetOptions = {}): Promise<Uint8Array> {
    const host = new URL(url).host;
    const run = (this.queues.get(host) ?? Promise.resolve()).then(() => this.getWithRetries(url, headers, opts.cooldown ?? true));
    this.queues.set(host, run.catch(() => undefined));
    return run;
  }

  /** Requests sent to `host` by this client so far (retries and cool-down retries included; fail-fast refusals not). */
  requests(host: string): number {
    return this.sent.get(host) ?? 0;
  }

  /** Names of the cookies held (values are never exposed or logged). */
  cookieNames(): string[] {
    return [...this.jar.keys()];
  }

  /** The cookies held and their earliest Max-Age/Expires (null = none set one). For a session store only (D54); never log it. */
  cookieState(): { cookies: Record<string, string>; expiresAt: number | null } {
    const ends = [...this.jar.values()].flatMap((c) => (c.expiresAt === null ? [] : [c.expiresAt]));
    return { cookies: Object.fromEntries([...this.jar].map(([k, c]) => [k, c.value])), expiresAt: ends.length ? Math.min(...ends) : null };
  }

  /** Replace the jar with stored cookies (D54); `{}` empties it. */
  setCookies(cookies: Record<string, string>, expiresAt: number | null = null) {
    this.jar.clear();
    for (const [k, value] of Object.entries(cookies)) this.jar.set(k, { value, expiresAt });
  }

  private async getWithRetries(url: string, headers: Record<string, string>, cooldown: boolean): Promise<Uint8Array> {
    let lenient = false;
    let cooledRetried = false;
    for (let attempt = 0; ; attempt++) {
      let retryAfterMs = 0;
      let failure: Error;
      try {
        const res = await this.paced(url, headers, lenient);
        if (this.opts.cookies) this.keepCookies(res);
        const body = new Uint8Array(await res.arrayBuffer());
        if (res.ok) return body;
        const location = res.headers.get('location');
        if (this.opts.redirects === 'manual' && res.status >= 300 && res.status < 400 && location) throw new RedirectError(res.status, url, location);
        const text = new TextDecoder().decode(body.subarray(0, 500));
        if (res.status === 403) {
          const ref = /Reference&#32;&#35;([^\s<]+)/.exec(text)?.[1]?.replaceAll('&#46;', '.');
          throw new SourceBlockedError(403, url, `403 blocked by ${new URL(url).host}${ref ? ` (ref ${ref})` : ''}`, ref);
        }
        failure = new HttpError(res.status, url, `HTTP ${res.status} from ${url}`);
        if (!RETRYABLE.has(res.status)) throw failure;
        retryAfterMs = Number(res.headers.get('retry-after') ?? 0) * 1000 || 0;
      } catch (err) {
        if (!lenient && isFoldedHeaderError(err)) {
          lenient = true; // re-request at once (still paced) without spending a retry
          attempt--;
          continue;
        }
        if (err instanceof RequestCapError) throw err; // nothing was sent; a retry would hit the same cap
        if (err instanceof SourceBlockedError && this.stop) {
          this.stop.blocked ??= err;
          throw err;
        }
        if (err instanceof SourceBlockedError && cooldown && this.opts.cooldown.hosts.includes(new URL(url).host)) {
          const cooled = this.startCooldown(new URL(url).host, err.ref);
          if (!cooled || cooledRetried) throw err;
          cooledRetried = true; // same request once more, after the cool-down; does not spend a retry
          attempt--;
          continue;
        }
        if (err instanceof HttpError && !RETRYABLE.has(err.status)) throw err;
        if (!(err instanceof HttpError) && this.opts.noRetryHosts.includes(new URL(url).host)) throw err; // D113: no response, no retry
        failure = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt >= this.opts.retries) throw failure;
      await this.opts.sleep(Math.max(this.opts.backoffMs * 2 ** attempt, retryAfterMs));
    }
  }

  private keepCookies(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair = '', ...attrs] = c.split(';');
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      const name = pair.slice(0, i).trim();
      const now = this.opts.now();
      const expiresAt = cookieExpiry(attrs, now);
      // RFC 6265 §5.3: an expiry at or before now deletes the cookie (D73); kept, it would expire the stored session at once
      if (expiresAt !== null && expiresAt <= now) this.jar.delete(name);
      else this.jar.set(name, { value: pair.slice(i + 1).trim(), expiresAt });
    }
  }

  /** False when the cap is reached: the host is then exhausted for this run. */
  private startCooldown(host: string, ref: string | undefined): boolean {
    const { ms, maxPerRun } = this.opts.cooldown;
    if (this.cooldowns >= maxPerRun) {
      this.exhausted.set(host, ref);
      return false;
    }
    const n = ++this.cooldowns;
    const until = this.opts.now() + ms;
    this.cooling.set(host, { until, n, ref });
    this.opts.log(
      `cool-down ${n}/${maxPerRun} start ${host} for ${ms / 60_000} min until ${new Date(until).toISOString()} (ref ${ref ?? 'none'})`,
    );
    return true;
  }

  private async paced(url: string, headers: Record<string, string>, lenient: boolean): Promise<Response> {
    const host = new URL(url).host;
    const stopped = this.stop?.blocked;
    if (stopped) {
      throw new SourceCoolingError(host, stopped.ref, `run stopped after the first 403 (${new URL(stopped.url).host}, ref ${stopped.ref ?? 'none'}; --no-cooldown); not sent`);
    }
    if (this.exhausted.has(host)) {
      const ref = this.exhausted.get(host);
      throw new SourceCoolingError(host, ref, `source cooling: ${host} used ${this.opts.cooldown.maxPerRun} cool-downs this run; not sent`);
    }
    const cool = this.cooling.get(host);
    if (cool) {
      const left = cool.until - this.opts.now();
      if (left > 0) await this.opts.sleep(left);
      this.cooling.delete(host);
      this.opts.log(`cool-down ${cool.n}/${this.opts.cooldown.maxPerRun} end ${host} (ref ${cool.ref ?? 'none'})`);
    }
    const hostMs = this.opts.hostIntervalMs[host] ?? 0;
    // Reserve the slot before sleeping, so two host queues never pick the same one.
    const due = Math.max(this.opts.now(), this.lastAt + this.opts.minIntervalMs, (this.hostLastAt.get(host) ?? -Infinity) + hostMs);
    this.lastAt = due;
    this.hostLastAt.set(host, due);
    const wait = due - this.opts.now();
    if (wait > 0) await this.opts.sleep(wait);
    const cookie = [...this.jar].map(([k, c]) => `${k}=${c.value}`).join('; ');
    const init = {
      headers: { 'User-Agent': this.opts.userAgent, ...headers, ...(cookie ? { Cookie: cookie } : {}) },
      ...(this.opts.redirects === 'manual' ? { redirect: 'manual' as const } : {}),
    };
    const cap = this.opts.maxRequests[host];
    if (cap !== undefined && this.requests(host) >= cap) throw new RequestCapError(host, cap);
    const ledger = this.ledger?.hosts.includes(host) ? this.ledger : undefined;
    const id = ledger ? await ledger.reserve(host, url) : undefined; // refused: throws, nothing sent
    this.sent.set(host, this.requests(host) + 1);
    try {
      const res = await (lenient ? this.opts.lenientFetch(url, init) : this.opts.fetch(url, init));
      if (ledger) await ledger.settle(id!, res.status);
      return res;
    } catch (err) {
      if (ledger) await ledger.settle(id!, isFoldedHeaderError(err) ? FOLDED : 0); // D113: 0 pauses BSE; a folded header did answer
      throw err;
    }
  }
}

/** Max-Age wins over Expires (RFC 6265 §5.3); null when the cookie sets neither or the value does not parse. */
function cookieExpiry(attrs: string[], now: number): number | null {
  const get = (name: string) => attrs.map((a) => a.trim()).find((a) => a.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1);
  const maxAge = Number(get('max-age'));
  if (get('max-age') !== undefined && Number.isFinite(maxAge)) return now + maxAge * 1000;
  const expires = Date.parse(get('expires') ?? '');
  return Number.isNaN(expires) ? null : expires;
}
