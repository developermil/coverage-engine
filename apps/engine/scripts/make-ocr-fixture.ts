// S39 (D112): builds test/fixtures/ocr/scanned-2p.pdf, two image-only pages (no text layer), like a scanned filing.
//   node apps/engine/scripts/make-ocr-fixture.ts
import { writeFileSync } from 'node:fs';
import { launch } from 'puppeteer-core';
import { chromiumPath } from '../src/digest/pdf.ts';

const pages = [
  `<h2>SAMPLE FINANCE LIMITED</h2><p>Outcome of the Board Meeting held on 27 October 2026</p>
   <p>The Board approved the unaudited financial results for the quarter ended 30 September 2026.
   Net interest income grew 14 per cent year on year to Rs 2,431 crore, driven by strong disbursement growth in rural markets.</p>
   <p>Gross stage 3 assets improved to 1.8 per cent from 2.1 per cent in the previous quarter.</p>`,
  `<p>The Company has appointed Mr. A. Kumar as Chief Financial Officer with effect from 1 November 2026.</p>
   <p>Management expects credit costs to remain within the guided range for the rest of the financial year.</p>
   <p>The Board also recommended an interim dividend of Rs 3 per equity share of face value Rs 10 each for the financial year 2026-27.</p>
   <p>For Sample Finance Limited<br>Company Secretary</p>`,
];
const browser = await launch({ executablePath: chromiumPath()!, headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  const shots: string[] = [];
  for (const body of pages) {
    await page.setViewport({ width: 1240, height: 1754 }); // A4 at 150 dpi
    await page.setContent(`<html style="background:#fff"><body style="background:#fff;color:#000;font-family:'Times New Roman',serif;font-size:30px;line-height:1.5;padding:120px;width:1000px">${body}</body>`);
    shots.push(Buffer.from(await page.screenshot({ type: 'png' })).toString('base64'));
  }
  await page.setContent(`<style>@page{size:A4;margin:0}img{width:210mm;height:297mm;display:block}</style>${shots.map((s) => `<img src="data:image/png;base64,${s}">`).join('')}`);
  const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
  writeFileSync(new URL('../test/fixtures/ocr/scanned-2p.pdf', import.meta.url), pdf);
  console.log(`scanned-2p.pdf ${pdf.length} bytes`);
} finally { await browser.close(); }
