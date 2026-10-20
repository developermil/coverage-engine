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
  retries: number;
  backoffMs: number; // doubles per retry; Retry-After wins when larger
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

/** One client per source: requests are serialised and spaced ≥ minIntervalMs apart, retries included. */
export class PoliteClient {
  private readonly opts: Required<PoliteClientOptions>;
  private queue: Promise<unknown> = Promise.resolve();
  private lastAt = -Infinity;

  constructor(opts: PoliteClientOptions) {
    this.opts = {
      fetch: (input, init) => fetch(input, init),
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
    for (let attempt = 0; ; attempt++) {
      let retryAfterMs = 0;
      let failure: Error;
      try {
        const res = await this.paced(url, headers);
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
        if (err instanceof HttpError && !RETRYABLE.has(err.status)) throw err;
        failure = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt >= this.opts.retries) throw failure;
      await this.opts.sleep(Math.max(this.opts.backoffMs * 2 ** attempt, retryAfterMs));
    }
  }

  private async paced(url: string, headers: Record<string, string>): Promise<Response> {
    const wait = this.lastAt + this.opts.minIntervalMs - this.opts.now();
    if (wait > 0) await this.opts.sleep(wait);
    this.lastAt = this.opts.now();
    return this.opts.fetch(url, { headers: { 'User-Agent': this.opts.userAgent, ...headers } });
  }
}
