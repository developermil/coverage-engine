import { describe, expect, it } from 'vitest';
import { LlmFatalError } from '../src/llm/types.ts';
import { SourceBlockedError, SourceCoolingError } from '../src/sources/http.ts';
import { stopMessage, trapBlocks } from '../src/stop.ts';

const blocked = () => new SourceBlockedError(403, 'https://api.bseindia.com/x', '403 blocked by api.bseindia.com (ref 18.abc)', '18.abc');

describe('demo stop line (B-09 fix c)', () => {
  it('a source that stays blocked gives "STOPPED: source blocked <host> (ref …)"', () => {
    expect(stopMessage(blocked())).toBe('STOPPED: source blocked api.bseindia.com (ref 18.abc)');
    expect(stopMessage(new SourceCoolingError('api.bseindia.com', '18.def', 'source cooling'))).toBe('STOPPED: source blocked api.bseindia.com (ref 18.def)');
    expect(stopMessage(new SourceCoolingError('api.bseindia.com', undefined, 'x'))).toBe('STOPPED: source blocked api.bseindia.com (ref none)');
  });

  it('LLM billing errors stop too; other errors are not swallowed', () => {
    expect(stopMessage(new LlmFatalError('Anthropic API 402: credit'))).toBe('STOPPED: Anthropic API 402: credit');
    expect(stopMessage(new Error('bug'))).toBeNull();
  });

  it('trapBlocks remembers a block that a stage turned into a string, and rethrow raises it', async () => {
    const source = { n: 0, async listFilings() { throw blocked(); }, async other() { this.n++; return 1; } };
    const t = trapBlocks(source);
    expect(await t.source.other()).toBe(1);
    expect(source.n).toBe(1); // `this` is the real source
    expect(() => t.rethrow()).not.toThrow();
    await t.source.listFilings().catch(() => 'stage logs a string');
    expect(() => t.rethrow()).toThrow(SourceBlockedError);
  });

  it('trapBlocks ignores ordinary errors (e.g. a 404)', async () => {
    const t = trapBlocks({ async get() { throw new Error('HTTP 404'); } });
    await t.source.get().catch(() => undefined);
    expect(() => t.rethrow()).not.toThrow();
  });
});
