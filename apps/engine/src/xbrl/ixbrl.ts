// BSE publishes some Integrated Filing quarters only as inline XBRL (.html, e.g. HUL Q1 FY27 on taxonomy 2026-01-31).
// This turns the inline facts back into a plain instance so parseResultsXbrl (B-07) reads them unchanged:
// contexts are copied as filed; ix:nonFraction values get their scale and sign applied (→ INR, like the .xml files).

const attrs = (s: string) => Object.fromEntries([...s.matchAll(/([\w:.-]+)\s*=\s*(['"])(.*?)\2/g)].map((m) => [m[1]!, m[3]!]));
const innerText = (s: string) => s.replace(/<[^>]*>/g, '').trim();
const xmlEsc = (s: string) => s.replace(/&(?![a-z]+;|#\d+;)/gi, '&amp;').replace(/</g, '&lt;');

/** "1,23,456.50" × 10^scale, done on the digits so no float noise creeps in. */
function scaled(text: string, scale: number, negative: boolean): string {
  const t = text.replace(/[,\s]/g, '');
  if (t === '' || t === '-') return '0'; // ixt:zerodash
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`inline XBRL: not a number "${text}"`);
  const [int = '', frac = ''] = t.split('.');
  let digits = int + frac;
  let point = int.length + scale;
  if (point > digits.length) digits = digits.padEnd(point, '0');
  if (point < 1) {
    digits = '0'.repeat(1 - point) + digits;
    point = 1;
  }
  const out = `${digits.slice(0, point)}.${digits.slice(point)}`.replace(/\.?0*$/, '').replace(/^0+(?=\d)/, '');
  return negative && out !== '0' ? `-${out}` : out;
}

export function ixbrlToInstance(html: string): string {
  const contexts = [...html.matchAll(/<xbrli:context\b[\s\S]*?<\/xbrli:context>/g)].map((m) => m[0]);
  const facts: string[] = [];
  for (const m of html.matchAll(/<ix:nonFraction\b([^>]*)>([\s\S]*?)<\/ix:nonFraction>/g)) {
    const a = attrs(m[1]!);
    if (!a.name || !a.contextRef) continue;
    const value = scaled(innerText(m[2]!), Number(a.scale ?? 0), a.sign === '-');
    const unit = a.unitRef ? ` unitRef="${a.unitRef}"` : '';
    facts.push(`<${a.name} contextRef="${a.contextRef}"${unit}>${value}</${a.name}>`);
  }
  for (const m of html.matchAll(/<ix:nonNumeric\b([^>]*)>([\s\S]*?)<\/ix:nonNumeric>/g)) {
    const a = attrs(m[1]!);
    if (!a.name || !a.contextRef) continue;
    let text = innerText(m[2]!);
    const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(text);
    if (a.format?.includes('datedaymonthyear') && dmy) text = `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    facts.push(`<${a.name} contextRef="${a.contextRef}">${xmlEsc(text)}</${a.name}>`);
  }
  if (contexts.length === 0 || facts.length === 0) throw new Error('inline XBRL: no contexts or facts found');
  const isIf = /in-capmkt/.test(html.slice(0, 5000));
  // The entry point names the sector (IFBanking, IFLI: B-07c), so it is kept as filed.
  const href = attrs(/<link:schemaRef\b([^>]*)>/.exec(html)?.[1] ?? '')['xlink:href'];
  const schemaRef = href ? `<link:schemaRef xlink:type="simple" xlink:href="${xmlEsc(href)}"/>\n` : '';
  return `<!--${isIf ? 'IFIndAs' : 'FRIndAs'} (converted from inline XBRL)-->
<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance" xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:link="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:in-capmkt="http://www.sebi.gov.in/xbrl/in-capmkt" xmlns:in-bse-fin="http://www.bseindia.com/xbrl/fin">
${schemaRef}${contexts.join('\n')}
${facts.join('\n')}
</xbrli:xbrl>
`;
}
