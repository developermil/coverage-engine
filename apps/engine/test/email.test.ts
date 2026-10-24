import { describe, expect, it } from 'vitest';
import { renderDigestHtml } from '../src/digest/email.ts';

const PDF = 'https://www.bseindia.com/xml-data/corpfiling/AttachHis/abc.pdf';

describe('plain HTML email (B-09, spec §6)', () => {
  const html = renderDigestHtml({
    forDate: '2026-10-23',
    signals: [{ stock: 'HINDUNILVR', ruleId: 'demand_inflection', kind: 'qual', severity: 3, text: 'rural <recovery>', link: PDF, page: 2, quote: 'We expect demand' }],
    footer: { analysed: 1, failed: [{ url: `${PDF}?x`, error: 'schema' }], needsOcr: ['https://ocr.example/a.pdf'], spendInr: 12.5, capInr: 200, droppedSignals: 1, newLlmCalls: 1 },
  });

  it('each signal links to the BSE PDF with its page', () => {
    expect(html).toContain(`href="${PDF}#page=2"`);
    expect(html).toContain('We expect demand');
  });

  it('escapes model text', () => {
    expect(html).toContain('rural &lt;recovery&gt;');
    expect(html).not.toContain('<recovery>');
  });

  it('footer: analysed / failed (with link) / needs_ocr / spend vs cap', () => {
    expect(html).toMatch(/Analysed: 1/);
    expect(html).toMatch(/Failed: 1/);
    expect(html).toContain(`${PDF}?x`);
    expect(html).toMatch(/needs OCR[^<]*: 1/i);
    expect(html).toMatch(/₹12\.50 of ₹200\.00/);
  });

  it('footer lists skipped prompt files (B-12b)', () => {
    const f = { analysed: 0, failed: [], needsOcr: [], spendInr: 0, capInr: 200, droppedSignals: 0, newLlmCalls: 0 };
    const withSkip = renderDigestHtml({ forDate: '2026-10-23', signals: [], footer: { ...f, skippedPrompts: ['core/bad.yaml: YAML: <oops>'] } });
    expect(withSkip).toMatch(/Prompt files skipped: 1/);
    expect(withSkip).toContain('core/bad.yaml: YAML: &lt;oops&gt;');
    expect(renderDigestHtml({ forDate: '2026-10-23', signals: [], footer: f })).toMatch(/Prompt files skipped: 0/);
  });

  it('footer shows the budget backlog (B-14, F4)', () => {
    const f = { analysed: 0, failed: [], needsOcr: [], spendInr: 49.9, capInr: 50, droppedSignals: 0, newLlmCalls: 0, backlog: 104 };
    expect(renderDigestHtml({ forDate: '2026-10-23', signals: [], footer: f })).toMatch(/Deferred to next run \(budget\): 104/);
  });
});
