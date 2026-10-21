import { chooseFiling, parseResultsXbrl, type MetricName, type XbrlResults } from '../xbrl/parse.ts';
import type { MetricRepo, MetricRow } from './repo.ts';

export type IngestResult = { kind: 'written'; basis: XbrlResults['basis']; periodEnd: string; rows: number } | { kind: 'skipped'; reason: string };

/**
 * B-07: the results XBRL files of one filing (standalone and/or consolidated) → `metric` rows for the quarter.
 * Consolidated wins when both exist; bank/NBFC/insurer filings are skipped and the reason logged.
 */
export async function ingestXbrl(opts: {
  repo: MetricRepo;
  stockId: number;
  sourceDocId: number | null;
  xmls: string[];
  log?: (message: string) => void;
}): Promise<IngestResult> {
  const { repo, stockId, sourceDocId, log = console.warn } = opts;
  const parsed = opts.xmls.map(parseResultsXbrl);
  const skipped = parsed.find((p) => p.kind === 'skipped');
  const chosen = chooseFiling(parsed.filter((p) => p.kind === 'results'));
  if (!chosen || skipped?.reason.startsWith('financial-sector')) {
    const reason = skipped?.reason ?? 'no XBRL files';
    log(`xbrl: stock ${stockId} doc ${sourceDocId}: skipped, ${reason}`);
    return { kind: 'skipped', reason };
  }
  for (const w of chosen.warnings) log(`xbrl: stock ${stockId} doc ${sourceDocId}: warning, ${w}`);
  const periodEnd = new Date(`${chosen.periodEnd}T00:00:00Z`);
  const rows: MetricRow[] = Object.entries(chosen.metrics).map(([metricName, m]) => ({
    stockId,
    periodEnd,
    metricName: metricName as MetricName,
    value: m.value,
    unit: m.unit,
    sourceDocId,
    method: m.method,
  }));
  await repo.upsertMetrics(rows);
  return { kind: 'written', basis: chosen.basis, periodEnd: chosen.periodEnd, rows: rows.length };
}
