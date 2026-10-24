import { describe, expect, it } from 'vitest';
import type { MetricRow } from '../src/metrics/repo.ts';
import { loadSignalsConfig, PatSurpriseRule } from '../src/signals/pat-surprise.ts';

const pat = (periodEnd: string, value: number, method: MetricRow['method'] = 'xbrl'): MetricRow => ({
  stockId: 1, periodEnd: new Date(`${periodEnd}T00:00:00Z`), metricName: 'pat_owners', value, unit: 'INR', sourceDocId: null, method,
});
const rule = new PatSurpriseRule(loadSignalsConfig().pat_surprise);
const stock = { id: 1 };

describe('pat_surprise (B-09, spec §5)', () => {
  it('config/signals.yaml: +25 % / −20 %', () => {
    expect(loadSignalsConfig().pat_surprise).toEqual({ up: 0.25, down: -0.2 });
  });

  it('fires on YoY ≥ +25 % (latest quarter vs same quarter last year)', () => {
    const s = rule.evaluate(stock, [pat('2025-06-30', 100), pat('2025-09-30', 500), pat('2026-03-31', 90), pat('2026-06-30', 130)]);
    expect(s).toMatchObject({ ruleId: 'pat_surprise', kind: 'quant', payload: { periodEnd: '2026-06-30', prevPeriodEnd: '2025-06-30' } });
    expect(s!.payload.growth).toBeCloseTo(0.3);
  });

  it('fires on ≤ −20 %, not in between', () => {
    expect(rule.evaluate(stock, [pat('2025-06-30', 100), pat('2026-06-30', 80)])).not.toBeNull();
    expect(rule.evaluate(stock, [pat('2025-06-30', 100), pat('2026-06-30', 81)])).toBeNull();
    expect(rule.evaluate(stock, [pat('2025-06-30', 100), pat('2026-06-30', 124)])).toBeNull();
  });

  it('uses XBRL values only, never LLM-sourced metrics', () => {
    expect(rule.evaluate(stock, [pat('2025-06-30', 100), pat('2026-06-30', 200, 'llm')])).toBeNull();
  });

  it('no signal without the year-ago quarter or with a non-positive base', () => {
    expect(rule.evaluate(stock, [pat('2026-03-31', 100), pat('2026-06-30', 200)])).toBeNull();
    expect(rule.evaluate(stock, [pat('2025-06-30', -10), pat('2026-06-30', 200)])).toBeNull();
  });
});
