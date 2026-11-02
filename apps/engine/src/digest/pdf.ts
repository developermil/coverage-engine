import { existsSync } from 'node:fs';
import { launch } from 'puppeteer-core';
import type { DigestJSON } from './digest-json.ts';
import { type EmailAttachment, renderEmailHtml, renderShortEmailHtml } from './email.ts';
import { scrubAddresses } from './send-once.ts';

/** D111: a PDF render that fails or takes longer than this sends the full HTML email instead. */
export const PDF_TIMEOUT_MS = 60_000;

/** `CHROMIUM_PATH`, else the image's Debian chromium, else a local Chrome / Edge (the PC, for tests and previews). */
export function chromiumPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.CHROMIUM_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
  return candidates.find((p): p is string => !!p && existsSync(p)) ?? null;
}

/** D116: no tenant id in what the analyst sees (files on disk keep the tenant folder). */
export const pdfName = (forDate: string) => `prebell-digest-${forDate}.pdf`;

/** D111 print CSS on the full digest HTML: A4, readable size, every card after the first starts a page, links stay links. */
const PRINT_CSS = `<style>
@page { size: A4; margin: 14mm 12mm; }
body { font-size: 14px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
[data-card] + [data-card] { break-before: page; }
[data-card] li, [data-client] li { break-inside: avoid; }
a { color: #0645ad; }
</style>`;

export const printHtml = (fullHtml: string) => fullHtml.replace(/<\/head>/i, `${PRINT_CSS}</head>`);

/** Headless Chromium (puppeteer-core + the system browser): HTML → A4 PDF. No network: the HTML is self-contained. */
export async function htmlToPdf(html: string, o: { executablePath: string; timeoutMs: number }): Promise<Buffer> {
  const browser = await launch({ executablePath: o.executablePath, headless: true, timeout: o.timeoutMs, protocolTimeout: o.timeoutMs,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run'] });
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setContent(html, { waitUntil: 'load', timeout: o.timeoutMs });
    return Buffer.from(await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, timeout: o.timeoutMs }));
  } finally {
    await browser.close().catch(() => {});
  }
}

/** The default renderer: the system Chromium, or a clear error (the caller falls back to the full email). */
export const systemPdf = (timeoutMs = PDF_TIMEOUT_MS) => (html: string) => {
  const exe = chromiumPath();
  if (!exe) return Promise.reject(new Error('no Chromium found (CHROMIUM_PATH, /usr/bin/chromium)'));
  return htmlToPdf(html, { executablePath: exe, timeoutMs });
};

/**
 * D111: the short email + `prebell-digest-<date>.pdf` (the full digest from the same DigestJSON). Never miss a
 * digest: when the render fails or takes longer than `timeoutMs`, the full HTML email goes out without an attachment.
 * D116: the PDF is rendered once, from the analyst copy (no ops rows), and rides on every email of the tenant; `html` is the
 * analyst's email, `opsHtml` Milind's (shadow / [COPY]) with the full ops footer.
 */
export async function composeDigestEmail(o: {
  digest: DigestJSON;
  tenantId: string | null;
  stockCount?: number;
  /** The card bar shown beside each score (settings card_threshold). */
  bar?: number;
  renderPdf: (html: string) => Promise<Buffer>;
  /** D120: the "Rate today's cards" reply address (the caller reads SMTP_USER at render time); never logged. */
  feedbackTo?: string;
  timeoutMs?: number;
  log?: (m: string) => void;
}): Promise<{ html: string; opsHtml: string; attachments: EmailAttachment[]; fallback: string | null }> {
  const { timeoutMs = PDF_TIMEOUT_MS } = o;
  const log = (m: string) => (o.log ?? console.error)(scrubAddresses(m)); // D116 / D120: no address in a log line
  const analyst = { audience: 'analyst', stocks: o.stockCount ?? 0, bar: o.bar, feedbackTo: o.feedbackTo } as const;
  const ops = { bar: o.bar, feedbackTo: o.feedbackTo };
  const full = await renderEmailHtml(o.digest, analyst);
  const label = `digest ${o.digest.forDate}${o.tenantId ? ` tenant=${o.tenantId}` : ''}`;
  let timer: NodeJS.Timeout | undefined;
  try {
    const t0 = Date.now();
    const pdf = await Promise.race([
      o.renderPdf(printHtml(full)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`took longer than ${timeoutMs} ms`)), timeoutMs); }),
    ]);
    log(`${label}: PDF ${pdf.length} bytes in ${Date.now() - t0} ms; short email + attachment`);
    const attachments = [{ filename: pdfName(o.digest.forDate), content: pdf, contentType: 'application/pdf' }];
    return { html: await renderShortEmailHtml(o.digest, analyst), opsHtml: await renderShortEmailHtml(o.digest, ops), attachments, fallback: null };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    log(`${label}: PDF render failed (${why}); sending the full HTML email instead`);
    return { html: full, opsHtml: await renderEmailHtml(o.digest, ops), attachments: [], fallback: why };
  } finally {
    clearTimeout(timer);
  }
}
