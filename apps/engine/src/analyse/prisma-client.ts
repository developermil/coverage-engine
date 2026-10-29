import type { PrismaClient } from '@ce/db';
import { notOcrWaiting } from './ocr-wait.ts';
import type { BlobStore } from '../blob/types.ts';
import type { ClientCardSection } from '../digest/digest-json.ts';
import type { ClientPromptSpec } from '../llm/client-prompt.ts';
import type { DocType } from '../sources/types.ts';
import { onePerQuarter } from './client.ts';
import { type ClientDoc, type ClientDocRepo, clientSection } from './prompt-test.ts';

type Db = Pick<PrismaClient, 'document' | 'metric' | 'analysis'>;

/** B-27: documents, page text and XBRL rows for the client layer, from Postgres + the blob store. */
export class PrismaClientDocRepo implements ClientDocRepo {
  private readonly db: Db;
  private readonly blobs: BlobStore;
  private readonly textRefs = new Map<number, string>();

  constructor(db: Db, blobs: BlobStore) {
    this.db = db;
    this.blobs = blobs;
  }

  /** Text-layer documents of these stocks and types (one per sha256 and stock, D21), filed since `since` or with these ids. */
  async list(o: { stockIds: number[]; docTypes: DocType[]; since?: Date; ids?: number[] }): Promise<ClientDoc[]> {
    const rows = await this.db.document.findMany({
      where: {
        stockId: { in: o.stockIds }, docType: { in: o.docTypes }, status: { in: ['extracted', 'analysed'] }, sha256: { not: null }, extraction: { needsOcr: false }, ...notOcrWaiting(new Date()), // D112
        OR: [{ linkStatus: null }, { linkStatus: { not: 'fetched' } }], // B-11b: a fetched link letter's transcript is the document
        ...(o.since && { filedAt: { gte: o.since } }), ...(o.ids && { id: { in: o.ids } }),
      },
      include: { stock: true, extraction: true },
      orderBy: { id: 'asc' },
    });
    const seen = new Set<string>();
    const out: ClientDoc[] = [];
    for (const d of rows) {
      if (seen.has(`${d.sha256}|${d.stockId}`)) continue;
      seen.add(`${d.sha256}|${d.stockId}`);
      this.textRefs.set(d.id, d.extraction!.textRef);
      out.push({ id: d.id, stockId: d.stockId, sha256: d.sha256!, docType: d.docType, url: d.url, filedAt: d.filedAt, pages: d.pages, stock: { name: d.stock.name, nseSymbol: d.stock.nseSymbol, symbol: d.stock.nseSymbol ?? d.stock.bseCode ?? d.stock.isin } });
    }
    return out;
  }

  async textByPage(doc: ClientDoc): Promise<string[]> {
    return JSON.parse(Buffer.from(await this.blobs.get(this.textRefs.get(doc.id)!)).toString('utf8')) as string[];
  }

  async metrics(stockId: number) {
    const rows = await this.db.metric.findMany({ where: { stockId, method: { in: ['xbrl', 'computed'] } } });
    return rows.map((r) => ({ periodEnd: r.periodEnd, metricName: r.metricName, value: Number(r.value) }));
  }

  /**
   * The digest's client sections: for each tenant, the stored client output (scope = tenant, current prompt version) of
   * each of its documents filed since `since`, checked against the page text; by stock symbol.
   */
  async sections(tenants: { id: string; stockIds: number[]; clients: ClientPromptSpec[] }[], since: Date): Promise<Map<string, Map<string, ClientCardSection[]>>> {
    const out = new Map<string, Map<string, ClientCardSection[]>>();
    for (const t of tenants) {
      if (!t.clients.length) continue;
      const bySymbol = new Map<string, ClientCardSection[]>();
      const docs = await this.list({ stockIds: t.stockIds, docTypes: [...new Set(t.clients.flatMap((c) => c.prompt.appliesTo))], since });
      for (const c of t.clients) {
        const answered: { doc: ClientDoc; output: unknown }[] = [];
        for (const doc of docs.filter((d) => c.prompt.appliesTo.includes(d.docType))) {
          const row = await this.db.analysis.findFirst({ where: { docSha256: doc.sha256, promptId: c.id, promptVersion: c.version, scope: t.id, layer: 'client' }, orderBy: { id: 'desc' } });
          if (row) answered.push({ doc, output: row.output });
        }
        // D67 (2): a source_docs prompt shows one answered document per stock and quarter (the deck replaces the results PDF)
        const shown = c.sourceDocs ? new Set(onePerQuarter(answered.map((a) => a.doc), c.sourceDocs)) : null;
        for (const a of answered.filter((x) => !shown || shown.has(x.doc))) {
          bySymbol.set(a.doc.stock.symbol, [...(bySymbol.get(a.doc.stock.symbol) ?? []), await clientSection(c, a.doc, a.output, this)]);
        }
      }
      out.set(t.id, bySymbol);
    }
    return out;
  }
}
