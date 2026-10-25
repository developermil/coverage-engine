import { chooseFiling, parseResultsXbrl, type MetricName, type XbrlResults } from '../xbrl/parse.ts';
import type { MetricRepo, MetricRow } from './repo.ts';

export type IngestResult = { kind: 'written'; basis: XbrlResults['basis']; periodEnd: string; rows: number } | { kind: 'skipped'; reason: string };

/**
 * B-07: the results XBRL files of one filing (standalone and/or consolidated) → `metric` rows for the quarter.
 * Consolidated wins when both exist; bank/NBFC/insurer filings go to the BFSI parser (B-07c; `industry` routes Ind-AS NBFCs).
 * A skipped file (unsupported format) writes nothing and logs the reason.
 */
export async function ingestXbrl(opts: {
  repo: MetricRepo;
  stockId: number;
  sourceDocId: number | null;
  xmls: string[];
  industry?: string;
  log?: (message: string) => void;
}): Promise<IngestResult> {
  const { repo, stockId, sourceDocId, log = console.warn } = opts;
  const parsed = opts.xmls.map((x) => parseResultsXbrl(x, { industry: opts.industry }));
  const skipped = parsed.find((p) => p.kind === 'skipped');
  const chosen = chooseFiling(parsed.filter((p) => p.kind === 'results'));
  if (!chosen || skipped?.reason.startsWith('unsupported ')) {
    const reason = skipped?.reason ?? 'no XBRL files';
    log(`xbrl: stock ${stockId} doc ${sourceDocId}: skipped, ${reason}`);
    return { kind: 'skipped', reason };
  }
  // D51: a lender's consolidated file may not report the NPA ratios (HDFCBANK files 0.00); take them from the standalone file.
  const standalone = parsed.find((p): p is XbrlResults => p.kind === 'results' && p.basis === 'standalone' && p.periodEnd === chosen.periodEnd);
  if (chosen.sector && standalone && standalone !== chosen) {
    for (const name of ['gnpa_pct', 'nnpa_pct'] as const) {
      // a standalone file without the ratio too leaves it unset (no undefined row)
      const m = standalone.metrics[name];
      if (m) chosen.metrics[name] ??= m;
    }
  }
  for (const w of chosen.warnings) log(`xbrl: stock ${stockId} doc ${sourceDocId}: warning, ${w}`);
  for (const [name, reason] of Object.entries(chosen.absent ?? {})) log(`xbrl: stock ${stockId} doc ${sourceDocId}: ${name} null, ${reason}`);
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
