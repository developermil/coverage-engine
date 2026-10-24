import { createTransport } from 'nodemailer';

export interface DigestSignal {
  stock: string;
  ruleId: string;
  kind: 'quant' | 'qual';
  severity: number;
  text: string;
  link: string; // the BSE PDF
  page: number | null;
  quote?: string;
  modelQuote?: string; // stored in signal.evidence.model_quote (D38); never rendered: the digest shows only filing text
}

/** R12: always present. */
export interface DigestFooter {
  analysed: number;
  failed: { url: string; error: string }[];
  needsOcr: string[]; // document URLs, scanned, not analysed in MVP
  spendInr: number;
  capInr: number;
  droppedSignals: number; // qual signals whose quote was not on their page
  newLlmCalls: number;
  skippedPrompts?: string[]; // `<file>: <problem>` for each invalid prompt file left out of the run (D38)
  backlog?: number; // F4: documents deferred to the next run because the budget was reached
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inr = (n: number) => `₹${n.toFixed(2)}`;

/** B-09 minimal email; react-email cards come with the digest bead (D14). */
export function renderDigestHtml(d: { forDate: string; signals: DigestSignal[]; footer: DigestFooter }): string {
  const rows = d.signals
    .map((s) => {
      const href = s.page ? `${s.link}#page=${s.page}` : s.link;
      const quote = s.quote ? `<br><i>“${esc(s.quote)}”</i>` : '';
      return `<li><b>${esc(s.stock)}</b> · ${esc(s.ruleId)} (${s.kind}, severity ${s.severity}): ${esc(s.text)}${quote}<br><a href="${esc(href)}">source${s.page ? `, page ${s.page}` : ''}</a></li>`;
    })
    .join('\n');
  const f = d.footer;
  const failed = f.failed.map((x) => `<li><a href="${esc(x.url)}">${esc(x.url)}</a>: ${esc(x.error)}</li>`).join('');
  const ocr = f.needsOcr.map((u) => `<li><a href="${esc(u)}">${esc(u)}</a></li>`).join('');
  const skipped = (f.skippedPrompts ?? []).map((x) => `<li>${esc(x)}</li>`).join('');
  return `<!doctype html>
<html><body style="font-family: sans-serif; max-width: 720px">
<h2>Coverage digest ${esc(d.forDate)}</h2>
${d.signals.length ? `<ol>\n${rows}\n</ol>` : '<p>No signals.</p>'}
<hr>
<p style="font-size: 13px; color: #555">
Analysed: ${f.analysed} · Failed: ${f.failed.length} · Scanned, needs OCR (not analysed): ${f.needsOcr.length} ·
Qual signals dropped (quote not on page): ${f.droppedSignals} · New LLM calls: ${f.newLlmCalls} · Prompt files skipped: ${f.skippedPrompts?.length ?? 0}<br>
LLM spend today: ${inr(f.spendInr)} of ${inr(f.capInr)} · Deferred to next run (budget): ${f.backlog ?? 0}
</p>
${failed ? `<p style="font-size: 13px">Failed:</p><ul style="font-size: 13px">${failed}</ul>` : ''}
${ocr ? `<p style="font-size: 13px">Needs OCR:</p><ul style="font-size: 13px">${ocr}</ul>` : ''}
${skipped ? `<p style="font-size: 13px">Prompt files skipped (invalid):</p><ul style="font-size: 13px">${skipped}</ul>` : ''}
<p style="font-size: 12px; color: #777">Automated summary of exchange filings. Not investment advice.</p>
</body></html>`;
}

export interface SmtpEnv {
  host: string;
  port: number;
  user: string;
  pass: string;
}

/** SMTP settings from .env (loaded by the app); the password is never logged. */
export function smtpFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpEnv {
  const missing = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`.env: missing ${missing.join(', ')}`);
  return { host: env.SMTP_HOST!, port: Number(env.SMTP_PORT), user: env.SMTP_USER!, pass: env.SMTP_PASS! };
}

/** D8: plain SMTP via nodemailer, to SMTP_USER. */
export async function sendEmail(smtp: SmtpEnv, subject: string, html: string): Promise<{ messageId: string }> {
  const transport = createTransport({ host: smtp.host, port: smtp.port, secure: smtp.port === 465, auth: { user: smtp.user, pass: smtp.pass } });
  const info = await transport.sendMail({ from: smtp.user, to: smtp.user, subject, html });
  return { messageId: info.messageId };
}
