import { getDocumentProxy } from 'unpdf';

/**
 * D61: the URLs of a PDF's Link annotations, in page order (internal destinations and other annotation kinds skipped). Read
 * only for a short link letter (D23); nothing here is requested.
 */
export async function pdfLinkUrls(bytes: Uint8Array): Promise<string[]> {
  const pdf = await getDocumentProxy(bytes.slice()); // pdf.js takes ownership of (detaches) the buffer it is given
  const urls: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const annotations = (await (await pdf.getPage(i)).getAnnotations()) as { subtype?: string; url?: string; unsafeUrl?: string }[];
    for (const a of annotations) {
      const url = a.url ?? a.unsafeUrl;
      if (a.subtype === 'Link' && url) urls.push(url);
    }
  }
  await pdf.cleanup();
  return urls;
}
