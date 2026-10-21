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

/** The exchange's CDN refused us (e.g. Akamai "Access Denied"). Not retried: retrying a block is not polite. */
export class SourceBlockedError extends HttpError {}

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
  /** A 403 from one of these hosts is retried once after `afterMs` (transient CDN blocks); a second 403 fails. */
  blockedRetry?: { hosts: string[]; afterMs: number };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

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

/** One client per source: requests are serialised and spaced ≥ minIntervalMs apart, retries included. */
export class PoliteClient {
  private readonly opts: Required<PoliteClientOptions>;
  private queue: Promise<unknown> = Promise.resolve();
  private lastAt = -Infinity;
  private readonly hostLastAt = new Map<string, number>();

  constructor(opts: PoliteClientOptions) {
    this.opts = {
      fetch: (input, init) => fetch(input, init),
      lenientFetch,
      blockedRetry: { hosts: [], afterMs: 0 },
      hostIntervalMs: {},
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...opts,
    };
  }

  get(url: string, headers: Record<string, string> = {}): Promise<Uint8Array> {
    const run = this.queue.then(() => this.getWithRetries(url, headers));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async getWithRetries(url: string, headers: Record<string, string>): Promise<Uint8Array> {
    let lenient = false;
    let blockedRetried = false;
    for (let attempt = 0; ; attempt++) {
      let retryAfterMs = 0;
      let failure: Error;
      try {
        const res = await this.paced(url, headers, lenient);
        const body = new Uint8Array(await res.arrayBuffer());
        if (res.ok) return body;
        const text = new TextDecoder().decode(body.subarray(0, 500));
        if (res.status === 403) {
          const ref = /Reference&#32;&#35;([^\s<]+)/.exec(text)?.[1]?.replaceAll('&#46;', '.');
          throw new SourceBlockedError(403, url, `403 blocked by ${new URL(url).host}${ref ? ` (ref ${ref})` : ''}`);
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
        if (err instanceof SourceBlockedError && !blockedRetried && this.opts.blockedRetry.hosts.includes(new URL(url).host)) {
          blockedRetried = true; // once, after a long pause; does not spend a retry
          await this.opts.sleep(this.opts.blockedRetry.afterMs);
          attempt--;
          continue;
        }
        if (err instanceof HttpError && !RETRYABLE.has(err.status)) throw err;
        failure = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt >= this.opts.retries) throw failure;
      await this.opts.sleep(Math.max(this.opts.backoffMs * 2 ** attempt, retryAfterMs));
    }
  }

  private async paced(url: string, headers: Record<string, string>, lenient: boolean): Promise<Response> {
    const host = new URL(url).host;
    const hostMs = this.opts.hostIntervalMs[host] ?? 0;
    const due = Math.max(this.lastAt + this.opts.minIntervalMs, (this.hostLastAt.get(host) ?? -Infinity) + hostMs);
    const wait = due - this.opts.now();
    if (wait > 0) await this.opts.sleep(wait);
    this.lastAt = this.opts.now();
    this.hostLastAt.set(host, this.lastAt);
    const init = { headers: { 'User-Agent': this.opts.userAgent, ...headers } };
    return lenient ? this.opts.lenientFetch(url, init) : this.opts.fetch(url, init);
  }
}
