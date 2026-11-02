import { isAbsolute, join, relative, resolve } from 'node:path';

/** The directory `ce serve` writes each tenant's served digest copy into (on the VM /app/data/digests). */
export const SERVE_DIR = 'data/digests';

/**
 * D122 (3): where `ce digest` writes. Without `--out`: the serve paths (`<serveDir>/<tenant>/<date>.html`, or
 * `<serveDir>/<date>.html` without tenants). With `--out`: only that path (several tenants: `<name>-<tenant>.html`);
 * a path inside the serve dir is refused, so a preview never overwrites a tenant's serve copy.
 */
export function digestOutPaths(o: { tenantIds: (string | null)[]; forDate: string; outFile?: string; serveDir?: string }): string[] {
  const serve = resolve(o.serveDir ?? SERVE_DIR);
  if (o.outFile === undefined) return o.tenantIds.map((t) => (t ? join(serve, t, `${o.forDate}.html`) : join(serve, `${o.forDate}.html`)));
  const out = resolve(o.outFile);
  const rel = relative(serve, out);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error(`--out ${o.outFile} is inside the serve dir ${serve}; pick a path outside it (a preview never overwrites a served digest)`);
  if (o.tenantIds.length <= 1) return [out];
  return o.tenantIds.map((t) => out.replace(/(\.html)?$/, `-${t ?? 'all'}.html`));
}
