import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PoliteClient } from '../src/sources/http.ts';

// BSE serves some PDFs with obsolete line folding (header lines starting with a space, recorded 2026-10-21
// from AttachLive/…HPCL 2026-05-13). Node's fetch rejects it: "Unexpected whitespace after header value".
const BODY = Buffer.from('%PDF-1.7 folded-header fixture');
const HEAD =
  'HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\n' +
  "Content-Security-Policy: default-src 'self';\r\n X-PERMITTED-CROSS-DOMAIN-POLICIES: none\r\n Expect-CT: max-age=604800, enforce\r\n" +
  `Content-Length: ${BODY.length}\r\nConnection: close\r\n\r\n`;

const requests: string[] = [];
const server = createServer((sock) => {
  let head = '';
  sock.on('data', (d) => {
    head += d.toString('latin1');
    if (head.includes('\r\n\r\n')) {
      requests.push(head);
      sock.end(Buffer.concat([Buffer.from(HEAD, 'latin1'), BODY]));
    }
  });
});
let base = '';
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

describe('PoliteClient lenient-parser fallback (B-05)', () => {
  it('retries a folded-header response once with insecureHTTPParser, same User-Agent', async () => {
    const client = new PoliteClient({ userAgent: 'coverage-engine/test', minIntervalMs: 5, retries: 0, backoffMs: 1 });
    expect(Buffer.from(await client.get(`${base}/a.pdf`))).toEqual(BODY);
    expect(requests).toHaveLength(2); // strict fetch (rejected) + lenient retry; retries: 0 is not consumed
    for (const r of requests) expect(r.toLowerCase()).toContain('user-agent: coverage-engine/test');
  });

  it('other network errors do not use the lenient path', async () => {
    let lenientCalls = 0;
    const client = new PoliteClient({
      userAgent: 'ua', minIntervalMs: 0, retries: 1, backoffMs: 1,
      fetch: async () => {
        throw new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
      },
      lenientFetch: async () => {
        lenientCalls++;
        return new Response('x');
      },
    });
    await expect(client.get('https://x/a.pdf')).rejects.toThrow(/fetch failed/);
    expect(lenientCalls).toBe(0);
  });
});
