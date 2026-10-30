import { Body, Container, Head, Heading, Hr, Html, Link, render, Section, Text } from '@react-email/components';
import { createTransport } from 'nodemailer';
import { createElement as h } from 'react';
import { factText, STATUS_TEXT } from '../analyse/client-report.ts';
import { type ClientCardSection, DISCLAIMER, type DigestCard, type DigestFooter, type DigestJSON } from './digest-json.ts';

const WIDTH = 600; // px: the email body and every element in it
const small = { fontSize: '13px', color: '#555', lineHeight: '1.4' };
const breakable = { overflowWrap: 'anywhere', wordBreak: 'break-word' } as const;
const inr = (n: number) => `₹${n.toFixed(2)}`;

/** Session-17 Q1: a URL inside an error text shows as host + first path segment + "…"; the full URL stays in the job log. */
export const shortUrls = (text: string) =>
  text.replace(/https?:\/\/([^/\s;,)]+)(\/[^/\s;,)?#]*)?[^\s;,)]*/g, (_m, host: string, seg?: string) => `${host}${seg && seg !== '/' ? `${seg}/` : '/'}…`);

function signalItem(s: DigestCard['signals'][number], i: number) {
  const href = s.page ? `${s.link}#page=${s.page}` : s.link;
  return h('li', { key: i, style: { marginBottom: '6px' } },
    h('b', null, `[${s.severity}] ${s.ruleId}`), ` (${s.kind}): ${s.text}${s.filings ? ` (${s.filings} filings)` : ''}`,
    s.quote ? h('div', { style: { fontStyle: 'italic', color: '#333' } }, `“${s.quote}”`) : null,
    h('div', null, h(Link, { href, style: { fontSize: '13px' } }, s.page ? `filing, page ${s.page}` : 'filing')),
  );
}

/** B-27: the tenant's checklist answers; quotes are filing text, figures are stored XBRL values. */
function clientSection(s: ClientCardSection, i: number) {
  return h('div', { key: `client-${i}`, 'data-client': s.promptId, style: { borderTop: '1px solid #eee', paddingTop: '6px', marginTop: '6px' } } as Record<string, unknown>,
    h(Text, { style: { ...small, margin: '0 0 4px' } }, h('b', null, 'Checklist'), ` · ${s.docLabel} · `, h(Link, { href: s.link }, 'filing')),
    h('ol', { style: { paddingLeft: '20px', margin: '0', fontSize: '13px' } }, s.answers.map((a, j) => {
      const figs = s.figures.filter((f) => f.questionId === a.questionId);
      return h('li', { key: j, style: { marginBottom: '4px' } },
        h('b', null, a.question), ' ',
        a.status === 'answered' ? a.answer : h('span', { style: { color: '#777' } }, STATUS_TEXT[a.status]),
        a.quote ? h('div', { style: { fontStyle: 'italic', color: '#333' } }, `“${a.quote}” `, h(Link, { href: `${s.link}#page=${a.page}` }, `p. ${a.page}`)) : null,
        figs.length ? h('div', { style: small }, `XBRL: ${figs.map((f) => `${f.metric} ${f.latest} (${f.periodEnd ?? '-'}) vs ${f.yearAgo} (${f.yearAgoEnd ?? '-'})`).join(' · ')}`) : null,
      );
    })),
    s.facts.length ? h(Text, { style: { ...small, margin: '4px 0 0' } }, `From the filing (display only): ${s.facts.map((f) => `${factText(f.label)} ${f.value} (p. ${f.page})`).join(' · ')}`) : null,
  );
}

/** D67 (3): a stock without a card: one line per answer with its page link, every "not addressed" in one line. */
function checklistUpdate(u: NonNullable<DigestJSON['checklistUpdates']>[number], i: number) {
  return h(Section, { key: `cu-${i}`, 'data-checklist-update': u.symbol, style: { borderTop: '1px solid #eee', padding: '6px 0', ...breakable } } as Record<string, unknown>,
    h(Text, { style: { margin: '0 0 2px', fontSize: '14px' } }, h('b', null, u.symbol)),
    ...u.sections.map((s, j) => {
      const answered = s.answers.filter((a) => a.status === 'answered');
      const missing = s.answers.filter((a) => a.status !== 'answered');
      return h('div', { key: j, style: { ...small, margin: '0 0 4px' } },
        h('div', null, `${s.docLabel} · `, h(Link, { href: s.link }, 'filing')),
        h('ul', { style: { paddingLeft: '20px', margin: '0' } },
          answered.map((a, k) => h('li', { key: k }, h('b', null, a.question), `: ${a.answer} `, h(Link, { href: `${s.link}#page=${a.page}` }, `p. ${a.page}`))),
          missing.length ? h('li', { key: 'na', style: { color: '#777' } }, `Not addressed: ${missing.map((a) => `${a.question}${a.status === 'quote_failed' ? ' (quote failed)' : ''}`).join(' · ')}`) : null),
        s.facts.length ? h('div', null, `From the filing (display only): ${s.facts.map((f) => `${factText(f.label)} ${f.value} (p. ${f.page})`).join(' · ')}`) : null,
      );
    }),
  );
}

/** B-15: a scenario line points at the card's numbered signals it cites (#id when the signal is not among the card's top 5). */
function citeText(c: DigestCard, ids: number[]) {
  const refs = ids.map((id) => {
    const n = c.signals.findIndex((s) => s.id === id);
    return n >= 0 ? String(n + 1) : `#${id}`;
  });
  return ` (signal${refs.length > 1 ? 's' : ''} ${refs.join(', ')})`;
}

function card(c: DigestCard, i: number) {
  const sc = c.scenarios;
  const cell = { verticalAlign: 'top', borderTop: '1px solid #eee', ...breakable };
  return h(Section, { key: i, 'data-card': c.stock.symbol, style: { border: '1px solid #ddd', borderRadius: '6px', padding: '12px', margin: '12px 0', ...breakable } } as Record<string, unknown>,
    h(Heading, { as: 'h3', style: { margin: '0 0 8px' } }, `${c.stock.symbol} · ${c.stock.name} · score ${c.score}`),
    h('ol', { style: { paddingLeft: '20px', margin: '0 0 8px' } }, c.signals.map(signalItem)),
    c.why ? h(Text, null, `Why it might be happening: ${c.why.join(' ')}`) : null,
    sc
      ? h('table', { width: '100%', cellPadding: 4, style: { borderCollapse: 'collapse', fontSize: '13px' } },
          h('tbody', null, (['bull', 'base', 'bear'] as const).map((k) =>
            h('tr', { key: k, 'data-scenario': k } as Record<string, unknown>,
              h('td', { width: 48, style: cell }, h('b', null, k)),
              h('td', { style: cell }, sc[k].map((l, j) => h('div', { key: j }, l.text, h('span', { style: { color: '#777' } }, citeText(c, l.signalIds)))))))))
      : h(Text, { style: small }, 'Scenarios: not generated (no LLM run for this card, budget reached, or the output failed validation).'),
    c.whatToCheck.length
      ? h('div', { 'data-what-to-check': '' } as Record<string, unknown>, h(Text, { style: { margin: '6px 0 0', fontSize: '13px' } }, h('b', null, 'What to check next')),
          h('ul', { style: { paddingLeft: '20px', margin: '0', fontSize: '13px' } }, c.whatToCheck.map((x, j) => h('li', { key: j }, x))))
      : null,
    ...(c.client ?? []).map(clientSection),
    h(Text, { style: { fontSize: '12px', color: '#777', margin: '4px 0 0' } }, DISCLAIMER),
  );
}

function footer(f: DigestFooter) {
  const list = (title: string, items: ReturnType<typeof h>[]) =>
    items.length ? [h(Text, { key: `${title}-t`, style: { ...small, margin: '8px 0 0' } }, title), h('ul', { key: `${title}-l`, style: { ...small, paddingLeft: '20px', margin: '0' } }, items)] : [];
  return h(Section, { style: { ...small, ...breakable } },
    h(Hr, null),
    h(Text, { style: small },
      `Discovered (24 h): ${f.discovered} · Analysed (24 h): ${f.analysed} · Failed: ${f.failed.length} · Scanned, needs OCR (not analysed): ${f.needsOcr.length} · ` +
        `Sources unreachable: ${f.sourcesUnreachable.length} · Stale data > ${f.staleDays} days: ${f.staleStocks.length} · Prompt files skipped: ${f.skippedPrompts.length}` +
        (f.droppedSignals === undefined ? '' : ` · Qual signals dropped (quote not on page): ${f.droppedSignals}`) +
        (f.linkOnly === undefined ? '' : ` · Transcript link only: ${f.linkOnly.length}`)),
    h(Text, { style: small }, `LLM spend today: ${inr(f.spendInr)} of ${inr(f.capInr)} · Deferred to next run (budget): ${f.backlog}`),
    f.bse
      ? h(Text, { style: small }, `BSE requests today (IST): api.bseindia.com ${f.bse.api} of ${f.bse.apiCap} · www.bseindia.com ${f.bse.www} of ${f.bse.wwwCap}${f.bse.pausedSince ? ` · BSE paused since ${f.bse.pausedSince}` : f.bse.paused ? ' · BSE paused today (blocked)' : ''}`)
      : null,
    ...list('Failed:', f.failed.map((x, i) => h('li', { key: i, 'data-failed': i } as Record<string, unknown>, h(Link, { href: x.url }, x.label), `: ${shortUrls(x.error)}`))),
    ...list('Needs OCR:', f.needsOcr.map((x, i) => h('li', { key: i, 'data-ocr': i } as Record<string, unknown>, h(Link, { href: x.url }, x.label)))),
    ...list('Transcript link only (not fetched):', (f.linkOnly ?? []).map((x, i) => h('li', { key: i, 'data-link-only': i } as Record<string, unknown>, h(Link, { href: x.url }, x.label), `: ${shortUrls(x.reason)}`))),
    ...list('Sources unreachable:', f.sourcesUnreachable.map((x, i) => h('li', { key: i }, shortUrls(x)))),
    ...list(`Stale data (latest XBRL quarter > ${f.staleDays} days old):`, f.staleStocks.map((x, i) => h('li', { key: i }, `${x.symbol}: ${x.lastPeriodEnd ? `last XBRL quarter ${x.lastPeriodEnd}` : 'no XBRL quarter'}`))),
    ...list('Prompt files skipped (invalid):', f.skippedPrompts.map((x, i) => h('li', { key: i }, x))),
    h(Text, { style: { fontSize: '12px', color: '#777' } }, DISCLAIMER),
  );
}

/**
 * spec §6 / D14 / D16: the email HTML, rendered with react-email from DigestJSON only. React escapes all text once; its
 * `&#x27;` for an apostrophe is turned back into ' (session-17: some viewers print the entity), which is safe because
 * React quotes every attribute with ".
 */
export function renderEmailHtml(d: DigestJSON): Promise<string> {
  const doc = h(Html, { lang: 'en' },
    h(Head, null),
    h(Body, { style: { fontFamily: 'Arial, sans-serif', backgroundColor: '#ffffff', margin: '0', padding: '0' } },
      h(Container, { style: { maxWidth: `${WIDTH}px`, width: '100%', padding: '0 8px' } },
        h(Heading, { as: 'h2' }, `Coverage digest ${d.forDate}`),
        d.cards.length ? d.cards.map(card) : h(Text, null, 'No stock reached the card threshold today.'),
        d.checklistUpdates?.length
          ? [h(Heading, { key: 'cu-t', as: 'h3', style: { margin: '16px 0 4px' } }, `Checklist updates (${d.checklistUpdates.length})`),
              ...d.checklistUpdates.map(checklistUpdate)]
          : null,
        d.overflow.length
          ? [h(Text, { key: 'o-t', style: { margin: '8px 0 0' } }, `More stocks with signals (${d.overflow.length}):`),
              h('ul', { key: 'o-l', style: { ...small, ...breakable } }, d.overflow.map((o, i) => h('li', { key: i }, `${o.stock.symbol} (score ${o.score}): ${o.top}`)))]
          : null,
        footer(d.footer),
      ),
    ),
  );
  return render(doc).then((html) => html.replaceAll('&#x27;', "'"));
}

/** D111: the footer counts in one line (the PDF and the full email list the documents). */
export const footerCounts = (f: DigestFooter) =>
  `Discovered (24 h): ${f.discovered} · Analysed (24 h): ${f.analysed} · Failed: ${f.failed.length} · Scanned, needs OCR (not analysed): ${f.needsOcr.length} · ` +
  `Transcript link only: ${f.linkOnly?.length ?? 0} · Sources unreachable: ${f.sourcesUnreachable.length} · Stale data: ${f.staleStocks.length} · ` +
  `Deferred (budget): ${f.backlog} · LLM spend today: ${inr(f.spendInr)} of ${inr(f.capInr)}`;

/**
 * D111: the short email that carries the PDF. Date, card count, each card stock with its score and one-line reason (its top
 * signal type + page link), the checklist-update count, the footer counts in one line and the disclaimer. No quotes.
 */
export function renderShortEmailHtml(d: DigestJSON): Promise<string> {
  const reason = (c: DigestCard) => {
    const s = c.signals[0];
    if (!s) return null;
    const href = s.page ? `${s.link}#page=${s.page}` : s.link;
    return [` · [${s.severity}] ${s.ruleId} · `, h(Link, { key: 'l', href }, s.page ? `p. ${s.page}` : 'filing')];
  };
  const doc = h(Html, { lang: 'en' },
    h(Head, null),
    h(Body, { style: { fontFamily: 'Arial, sans-serif', backgroundColor: '#ffffff', margin: '0', padding: '0' } },
      h(Container, { style: { maxWidth: `${WIDTH}px`, width: '100%', padding: '0 8px' } },
        h(Heading, { as: 'h2' }, `Coverage digest ${d.forDate}`),
        h(Text, null, `${d.cards.length} card(s). The full digest (quotes, scenarios, checklist, overflow) is in the attached PDF.`),
        d.cards.length
          ? h('ol', { style: { paddingLeft: '20px', fontSize: '14px', ...breakable } }, d.cards.map((c, i) =>
              h('li', { key: i, 'data-short-card': c.stock.symbol, style: { marginBottom: '4px' } } as Record<string, unknown>, h('b', null, c.stock.symbol), ` score ${c.score}`, reason(c))))
          : h(Text, null, 'No stock reached the card bar today.'),
        h(Text, { style: small }, `Checklist updates: ${d.checklistUpdates?.length ?? 0} · More stocks with signals: ${d.overflow.length}`),
        h(Hr, null),
        h(Text, { style: { ...small, ...breakable } }, footerCounts(d.footer)),
        h(Text, { style: { fontSize: '12px', color: '#777' } }, DISCLAIMER),
      ),
    ),
  );
  return render(doc).then((html) => html.replaceAll('&#x27;', "'"));
}

/**
 * B-16 600 px check: the body sits in a max-width 600 px container; no element sets a width, min-width or max-width over
 * 600 px (attribute or CSS, px or em at 16 px); no visible word is longer than 60 characters (it would push the layout
 * wider on a phone). Returns the problems; [] passes.
 */
export function widthProblems(html: string, max = WIDTH): string[] {
  const out: string[] = [];
  if (!new RegExp(`max-width:\\s*${max}px`).test(html)) out.push(`no max-width:${max}px container`);
  for (const m of html.matchAll(/\swidth="(\d+)"/g)) if (Number(m[1]) > max) out.push(`width="${m[1]}"`);
  for (const m of html.matchAll(/(?:^|[;\s"'{])((?:min-|max-)?width)\s*:\s*(\d+(?:\.\d+)?)(px|em|rem)/g)) {
    const px = Number(m[2]) * (m[3] === 'px' ? 1 : 16);
    if (px > max) out.push(`${m[1]}:${m[2]}${m[3]}`);
  }
  const text = html.replace(/<head[\s\S]*?<\/head>/i, '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;|&#\d+;/g, ' ');
  for (const w of text.split(/\s+/)) if (w.length > 60) out.push(`long word: ${w.slice(0, 40)}…`);
  return out;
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

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

/** D8: plain SMTP via nodemailer, to SMTP_USER unless D96's routing gives the recipients; D111: the digest PDF rides along. */
export async function sendEmail(smtp: SmtpEnv, subject: string, html: string, rcpt?: { to: string[]; bcc: string[]; attachments?: EmailAttachment[] }): Promise<{ messageId: string }> {
  const transport = createTransport({ host: smtp.host, port: smtp.port, secure: smtp.port === 465, auth: { user: smtp.user, pass: smtp.pass } });
  const info = await transport.sendMail({ from: smtp.user, to: rcpt?.to ?? smtp.user, ...(rcpt?.bcc.length ? { bcc: rcpt.bcc } : {}), subject, html, ...(rcpt?.attachments?.length ? { attachments: rcpt.attachments } : {}) });
  return { messageId: info.messageId };
}
