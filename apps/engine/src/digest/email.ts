import { Body, Container, Head, Heading, Hr, Html, Link, render, Section, Text } from '@react-email/components';
import { createTransport } from 'nodemailer';
import { createElement as h } from 'react';
import { factText, STATUS_TEXT } from '../analyse/client-report.ts';
import { type ClientCardSection, DISCLAIMER, type DigestCard, type DigestFooter, type DigestJSON } from './digest-json.ts';
import { feedbackMailto } from '../feedback/feedback.ts';
import { KIND_TEXT, pagesAnalysedText, scoreText, signalLabel } from './labels.ts';
import { scoringSignals } from './repeats.ts';

const WIDTH = 600; // px: the email body and every element in it
const small = { fontSize: '13px', color: '#555', lineHeight: '1.4' };
const breakable = { overflowWrap: 'anywhere', wordBreak: 'break-word' } as const;
const inr = (n: number) => `₹${n.toFixed(2)}`;

/**
 * D116: who reads a rendering. `ops` (Milind: shadow, the [COPY] email, the serve copy on disk) has every internal row;
 * `analyst` drops spend, budget, BSE, backlog, failed/OCR and model rows and keeps one plain coverage line.
 */
export interface Audience {
  audience?: 'ops' | 'analyst';
  /** The tenant's stock count, for the analyst coverage line. */
  stocks?: number;
  /** The card bar shown beside each score (settings card_threshold; D110: 5). */
  bar?: number;
  /** D120: the reply address for "Rate today's cards" (SMTP_USER, read by the caller at render time; never logged). */
  feedbackTo?: string;
}

/** D116 (1d): the analyst sees a plain label; Milind's copy adds the rule id in brackets. */
const labelOf = (s: { ruleId: string; text: string; soft?: string }, aud: Audience) => `${signalLabel(s)}${aud.audience === 'analyst' ? '' : ` (${s.ruleId})`}`;
const scoreOf = (score: number, aud: Audience) => scoreText(score, aud.bar ?? 5);
/** An overflow row's `top` is `<rule id>: <text>` (digest/build.ts). */
const overflowTop = (top: string, aud: Audience, soft?: string) => {
  const i = top.indexOf(': ');
  return i < 0 ? top : `${labelOf({ ruleId: top.slice(0, i), text: top.slice(i + 2), ...(soft && { soft }) }, aud)}: ${top.slice(i + 2)}`;
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** D116: `2026-11-02` → "Mon 2 Nov" (the subject), with the year → "Mon 2 Nov 2026" (the heading). */
export function digestDay(forDate: string, year = false): string {
  const d = new Date(`${forDate}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year ? ` ${d.getUTCFullYear()}` : ''}`;
}
const heading = (d: DigestJSON) => `Prebell digest, ${digestDay(d.forDate, true)}`;
const coverageLine = (f: DigestFooter, stocks = 0) => `Checked ${f.discovered} filings across ${stocks} stocks in the last 24 h`;

/** Session-17 Q1: a URL inside an error text shows as host + first path segment + "…"; the full URL stays in the job log. */
export const shortUrls = (text: string) =>
  text.replace(/https?:\/\/([^/\s;,)]+)(\/[^/\s;,)?#]*)?[^\s;,)]*/g, (_m, host: string, seg?: string) => `${host}${seg && seg !== '/' ? `${seg}/` : '/'}…`);

function signalItem(s: DigestCard['signals'][number], i: number, aud: Audience = {}) {
  const href = s.page ? `${s.link}#page=${s.page}` : s.link;
  return h('li', { key: i, style: { marginBottom: '6px' } },
    h('b', null, `[${s.severity}] ${labelOf(s, aud)}`), ` (${KIND_TEXT[s.kind]}): ${s.text}${s.filings ? ` (${s.filings} filings)` : ''}`,
    s.quote ? h('div', { style: { fontStyle: 'italic', color: '#333' } }, `“${s.quote}”`) : null,
    h('div', null, h(Link, { href, style: { fontSize: '13px' } }, s.page ? `filing, page ${s.page}` : 'filing'), s.pagesAnalysed ? ` ${pagesAnalysedText(s.pagesAnalysed)}` : null), // D122 (5)
  );
}

/** B-27: the tenant's checklist answers; quotes are filing text, figures are stored XBRL values. */
function clientSection(s: ClientCardSection, i: number, aud: Audience = {}) {
  const analyst = aud.audience === 'analyst';
  return h('div', { key: `client-${i}`, 'data-client': s.promptId, style: { borderTop: '1px solid #eee', paddingTop: '6px', marginTop: '6px' } } as Record<string, unknown>,
    h(Text, { style: { ...small, margin: '0 0 4px' } }, h('b', null, 'Checklist'), ` · ${s.docLabel}${s.pagesAnalysed ? ` ${pagesAnalysedText(s.pagesAnalysed)}` : ''} · `, h(Link, { href: s.link }, 'filing')),
    h('ol', { style: { paddingLeft: '20px', margin: '0', fontSize: '13px' } }, s.answers.map((a, j) => {
      const figs = s.figures.filter((f) => f.questionId === a.questionId);
      return h('li', { key: j, style: { marginBottom: '4px' } },
        h('b', null, a.question), ' ',
        a.status === 'answered' ? a.answer : h('span', { style: { color: '#777' } }, analyst ? STATUS_TEXT.not_addressed : STATUS_TEXT[a.status]),
        a.quote ? h('div', { style: { fontStyle: 'italic', color: '#333' } }, `“${a.quote}” `, h(Link, { href: `${s.link}#page=${a.page}` }, `p. ${a.page}`)) : null,
        figs.length ? h('div', { style: small }, `XBRL: ${figs.map((f) => `${f.metric} ${f.latest} (${f.periodEnd ?? '-'}) vs ${f.yearAgo} (${f.yearAgoEnd ?? '-'})`).join(' · ')}`) : null,
      );
    })),
    s.facts.length ? h(Text, { style: { ...small, margin: '4px 0 0' } }, `From the filing (display only): ${s.facts.map((f) => `${factText(f.label)} ${f.value} (p. ${f.page})`).join(' · ')}`) : null,
  );
}

/** D67 (3): a stock without a card: one line per answer with its page link, every "not addressed" in one line. */
function checklistUpdate(u: NonNullable<DigestJSON['checklistUpdates']>[number], i: number, aud: Audience = {}) {
  const analyst = aud.audience === 'analyst';
  return h(Section, { key: `cu-${i}`, 'data-checklist-update': u.symbol, style: { borderTop: '1px solid #eee', padding: '6px 0', ...breakable } } as Record<string, unknown>,
    h(Text, { style: { margin: '0 0 2px', fontSize: '14px' } }, h('b', null, u.symbol)),
    ...u.sections.map((s, j) => {
      const answered = s.answers.filter((a) => a.status === 'answered');
      const missing = s.answers.filter((a) => a.status !== 'answered');
      return h('div', { key: j, style: { ...small, margin: '0 0 4px' } },
        h('div', null, `${s.docLabel}${s.pagesAnalysed ? ` ${pagesAnalysedText(s.pagesAnalysed)}` : ''} · `, h(Link, { href: s.link }, 'filing')),
        h('ul', { style: { paddingLeft: '20px', margin: '0' } },
          answered.map((a, k) => h('li', { key: k }, h('b', null, a.question), `: ${a.answer} `, h(Link, { href: `${s.link}#page=${a.page}` }, `p. ${a.page}`))),
          missing.length ? h('li', { key: 'na', style: { color: '#777' } }, `Not addressed: ${missing.map((a) => `${a.question}${a.status === 'quote_failed' && !analyst ? ' (quote failed)' : ''}`).join(' · ')}`) : null),
        s.facts.length ? h('div', null, `From the filing (display only): ${s.facts.map((f) => `${factText(f.label)} ${f.value} (p. ${f.page})`).join(' · ')}`) : null,
      );
    }),
  );
}

/** B-15: a scenario line points at the card's numbered signals it cites. A signal not among the card's top 5 is `#id` on Milind's copy; the analyst does not see it (S43). */
function citeText(c: DigestCard, ids: number[], aud: Audience = {}) {
  const refs = ids.flatMap((id) => {
    const n = c.signals.findIndex((s) => s.id === id);
    if (n >= 0) return [String(n + 1)];
    return aud.audience === 'analyst' ? [] : [`#${id}`];
  });
  if (!refs.length) return '';
  return ` (signal${refs.length > 1 ? 's' : ''} ${refs.join(', ')})`;
}

/** D120: one "Rate today's cards" mailto per digest, near the top; only when the caller passes the reply address. */
function feedbackLink(d: DigestJSON, aud: Audience) {
  if (!aud.feedbackTo || !d.cards.length) return null;
  const href = feedbackMailto(aud.feedbackTo, d.forDate, d.cards.map((c) => c.stock.symbol));
  return h(Text, { style: { ...small, margin: '0 0 8px' } }, h(Link, { href, style: { fontWeight: 'bold' } }, "Rate today's cards"), ': reply Y (useful) or N (noise) next to each card.');
}

const NEW_TAG = h('span', { style: { fontSize: '12px', color: '#fff', backgroundColor: '#1a7f37', borderRadius: '3px', padding: '1px 5px', marginLeft: '6px', verticalAlign: 'middle' } }, 'New today');

/** D119: full cards (new or unclassified) and the repeats, each in score order. */
const splitRepeats = (d: DigestJSON) => ({ full: d.cards.filter((c) => c.seen !== 'repeat'), repeats: d.cards.filter((c) => c.seen === 'repeat') });

/** D119: a repeat card in one line: symbol, score, scoring signal types, first shown. */
function repeatLines(repeats: DigestCard[], aud: Audience) {
  if (!repeats.length) return null;
  return [
    h(Text, { key: 'r-t', style: { margin: '12px 0 0' } }, `Shown before, no new filing (${repeats.length}):`),
    h('ul', { key: 'r-l', style: { ...small, ...breakable } }, repeats.map((c, i) =>
      h('li', { key: i, 'data-repeat': c.stock.symbol } as Record<string, unknown>,
        `${c.stock.symbol} · score ${scoreOf(c.score, aud)} · ${scoringSignals(c).map((s) => labelOf(s, aud)).join(', ')} · ${c.firstShown ? `first shown ${digestDay(c.firstShown)}` : 'first shown: not on record'}`))),
  ];
}

function card(c: DigestCard, i: number, aud: Audience = {}) {
  const analyst = aud.audience === 'analyst';
  const sc = c.scenarios;
  const cell = { verticalAlign: 'top', borderTop: '1px solid #eee', ...breakable };
  return h(Section, { key: i, 'data-card': c.stock.symbol, style: { border: '1px solid #ddd', borderRadius: '6px', padding: '12px', margin: '12px 0', ...breakable } } as Record<string, unknown>,
    h(Heading, { as: 'h3', style: { margin: '0 0 8px' } }, `${c.stock.symbol} · ${c.stock.name} · score ${scoreOf(c.score, aud)}`, c.seen === 'new' ? NEW_TAG : null),
    h('ol', { style: { paddingLeft: '20px', margin: '0 0 8px' } }, c.signals.map((s, j) => signalItem(s, j, aud))),
    c.why ? h(Text, null, `Why it might be happening: ${c.why.join(' ')}`) : null,
    sc
      ? h('table', { width: '100%', cellPadding: 4, style: { borderCollapse: 'collapse', fontSize: '13px' } },
          h('tbody', null, (['bull', 'base', 'bear'] as const).map((k) =>
            h('tr', { key: k, 'data-scenario': k } as Record<string, unknown>,
              h('td', { width: 48, style: cell }, h('b', null, k)),
              h('td', { style: cell }, sc[k].map((l, j) => h('div', { key: j }, l.text, h('span', { style: { color: '#777' } }, citeText(c, l.signalIds, aud)))))))))
      : h(Text, { style: small }, analyst ? 'Scenarios: not generated for this card.' : 'Scenarios: not generated (no LLM run for this card, budget reached, or the output failed validation).'),
    c.whatToCheck.length
      ? h('div', { 'data-what-to-check': '' } as Record<string, unknown>, h(Text, { style: { margin: '6px 0 0', fontSize: '13px' } }, h('b', null, 'What to check next')),
          h('ul', { style: { paddingLeft: '20px', margin: '0', fontSize: '13px' } }, c.whatToCheck.map((x, j) => h('li', { key: j }, x))))
      : null,
    ...(c.client ?? []).map((s, j) => clientSection(s, j, aud)),
    h(Text, { style: { fontSize: '12px', color: '#777', margin: '4px 0 0' } }, DISCLAIMER),
  );
}

/** D122 (4): the day's spend incl GST with its basis, and the scenario_writer part when known. */
const spendText = (f: DigestFooter) =>
  `${inr(f.spendInr)}${f.fx ? ` incl ${Math.round(f.fx.gst * 100)}% GST at ₹${f.fx.usdInr}/$` : ''}${f.scenarioInr === undefined ? '' : ` (scenario_writer ${inr(f.scenarioInr)})`}`;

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
    h(Text, { style: small }, `LLM spend today: ${spendText(f)} of ${inr(f.capInr)} · Deferred to next run (budget): ${f.backlog}`),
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

/** D116: the analyst's footer: one plain coverage line and the disclaimer. */
const analystFooter = (f: DigestFooter, stocks?: number) =>
  h(Section, { style: { ...small, ...breakable } }, h(Hr, null), h(Text, { style: small }, coverageLine(f, stocks)), h(Text, { style: { fontSize: '12px', color: '#777' } }, DISCLAIMER));

/**
 * spec §6 / D14 / D16: the email HTML, rendered with react-email from DigestJSON only. React escapes all text once; its
 * `&#x27;` for an apostrophe is turned back into ' (session-17: some viewers print the entity), which is safe because
 * React quotes every attribute with ".
 */
export function renderEmailHtml(d: DigestJSON, a: Audience = {}): Promise<string> {
  const doc = h(Html, { lang: 'en' },
    h(Head, null),
    h(Body, { style: { fontFamily: 'Arial, sans-serif', backgroundColor: '#ffffff', margin: '0', padding: '0' } },
      h(Container, { style: { maxWidth: `${WIDTH}px`, width: '100%', padding: '0 8px' } },
        h(Heading, { as: 'h2' }, heading(d)),
        feedbackLink(d, a),
        d.cards.length ? splitRepeats(d).full.map((c, i) => card(c, i, a)) : h(Text, null, 'No stock reached the card threshold today.'),
        repeatLines(splitRepeats(d).repeats, a),
        d.checklistUpdates?.length
          ? [h(Heading, { key: 'cu-t', as: 'h3', style: { margin: '16px 0 4px' } }, `Checklist updates (${d.checklistUpdates.length})`),
              ...d.checklistUpdates.map((u, i) => checklistUpdate(u, i, a))]
          : null,
        d.overflow.length
          ? [h(Text, { key: 'o-t', style: { margin: '8px 0 0' } }, `More stocks with signals (${d.overflow.length}):`),
              h('ul', { key: 'o-l', style: { ...small, ...breakable } }, d.overflow.map((o, i) => h('li', { key: i }, `${o.stock.symbol} (score ${o.score.toFixed(1)}): ${overflowTop(o.top, a, o.soft)}`)))]
          : null,
        a.audience === 'analyst' ? analystFooter(d.footer, a.stocks) : footer(d.footer),
      ),
    ),
  );
  return render(doc).then((html) => html.replaceAll('&#x27;', "'"));
}

/**
 * D111: the short email that carries the PDF. Date, card count, each card stock with its score and one-line reason (its top
 * signal type + page link), the checklist-update count, the footer and the disclaimer. No quotes. D116: the analyst gets one
 * coverage line as the footer; the ops version (shadow, [COPY]) gets the full footer with its lists.
 */
export function renderShortEmailHtml(d: DigestJSON, a: Audience = {}): Promise<string> {
  const reason = (c: DigestCard) => {
    const s = c.signals[0];
    if (!s) return null;
    const href = s.page ? `${s.link}#page=${s.page}` : s.link;
    return [` · [${s.severity}] ${labelOf(s, a)} · `, h(Link, { key: 'l', href }, s.page ? `p. ${s.page}` : 'filing')];
  };
  const { full, repeats } = splitRepeats(d);
  const marked = d.cards.some((c) => c.seen);
  const doc = h(Html, { lang: 'en' },
    h(Head, null),
    h(Body, { style: { fontFamily: 'Arial, sans-serif', backgroundColor: '#ffffff', margin: '0', padding: '0' } },
      h(Container, { style: { maxWidth: `${WIDTH}px`, width: '100%', padding: '0 8px' } },
        h(Heading, { as: 'h2' }, heading(d)),
        feedbackLink(d, a),
        h(Text, null, `${d.cards.length} card(s)${marked ? `, ${full.length} new` : ''}. The full digest (quotes, scenarios, checklist, overflow) is in the attached PDF.`),
        full.length
          ? h('ol', { style: { paddingLeft: '20px', fontSize: '14px', ...breakable } }, full.map((c, i) =>
              h('li', { key: i, 'data-short-card': c.stock.symbol, style: { marginBottom: '4px' } } as Record<string, unknown>, h('b', null, c.stock.symbol), ` score ${scoreOf(c.score, a)}`, reason(c), c.seen === 'new' ? NEW_TAG : null)))
          : d.cards.length ? null : h(Text, null, 'No stock reached the card bar today.'),
        repeatLines(repeats, a),
        h(Text, { style: small }, `Checklist updates: ${d.checklistUpdates?.length ?? 0} · More stocks with signals: ${d.overflow.length}`),
        a.audience === 'analyst' ? analystFooter(d.footer, a.stocks) : footer(d.footer), // D116: Milind's copy keeps every ops row and list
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
