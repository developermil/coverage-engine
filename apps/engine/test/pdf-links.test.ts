import { readFileSync } from 'node:fs';
import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';
import { linkLetter } from '../src/extract/link-letter.ts';
import { pdfLinkUrls } from '../src/extract/pdf-links.ts';

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/letters/${name}`, import.meta.url)));
const pages = async (bytes: Uint8Array) => (await extractText(bytes.slice(), { mergePages: false })).text as string[];

describe('link annotations of the saved COFORGE letters (offline, session-11 Q1)', () => {
  it('reads every Link annotation URL of the letter, in page order', async () => {
    const sep = await pdfLinkUrls(fixture('coforge-20260915.pdf'));
    expect(sep).toHaveLength(2);
    expect(sep[0]).toBe('http://www.coforge.com/');
    expect(sep[1]).toMatch(/^https:\/\/ind01\.safelinks\.protection\.outlook\.com\/\?url=https%3A%2F%2Finvestors\.coforge\.com%2F/);
    expect(await pdfLinkUrls(fixture('coforge-20260728.pdf'))).toEqual(['http://www.coforge.com/', 'https://investors.coforge.com/hubfs/Coforge-Audio-Recording-July28-2026.mp3?hsLang=en']);
  });

  it('15 Sep letter: printed text alone is link only; with its annotations it is the one transcript PDF on investors.coforge.com', async () => {
    const bytes = fixture('coforge-20260915.pdf');
    const text = await pages(bytes);
    expect(linkLetter(text)).toMatchObject({ kind: 'link_only' });
    expect(linkLetter(text, await pdfLinkUrls(bytes))).toEqual({
      kind: 'link',
      url: 'https://investors.coforge.com/hubfs/Coforge%20Limited%20Conference%20Call%20September%2014%202026_vf.pdf?hsLang=en',
    });
  });

  it('28 Jul letter: its only annotated file is an .mp3, so it stays link only', async () => {
    const bytes = fixture('coforge-20260728.pdf');
    expect(linkLetter(await pages(bytes), await pdfLinkUrls(bytes))).toMatchObject({
      kind: 'link_only',
      reason: 'audio only (.mp3): no PDF URL on the company domain',
      urls: expect.arrayContaining(['https://investors.coforge.com/hubfs/Coforge-Audio-Recording-July28-2026.mp3?hsLang=en']),
    });
  });
});
