import { BatchSubmitError } from './llm/batch.ts';
import { LlmBudgetError, LlmFatalError } from './llm/types.ts';
import { SourceBlockedError, SourceCoolingError } from './sources/http.ts';
import { RunLockBusyError } from './stages/run-lock.ts';

const isBlock = (err: unknown): err is SourceBlockedError | SourceCoolingError => err instanceof SourceBlockedError || err instanceof SourceCoolingError;

/** The one-line `STOPPED: …` for errors that end a run without a stack trace, or null for real bugs. */
export function stopMessage(err: unknown): string | null {
  if (err instanceof BatchSubmitError) return `STOPPED: ${err.message}`; // D89: a rejected batch submit, not retried
  if (err instanceof LlmFatalError || err instanceof LlmBudgetError) return `STOPPED: ${err.message}`; // billing/auth/budget: no retry
  if (err instanceof SourceBlockedError) return `STOPPED: source blocked ${new URL(err.url).host} (ref ${err.ref ?? 'none'})`;
  if (err instanceof SourceCoolingError) return `STOPPED: source blocked ${err.host} (ref ${err.ref ?? 'none'})`;
  if (err instanceof RunLockBusyError) return `STOPPED: ${err.message}`;
  return null;
}

/**
 * Wraps a source so a block (after the client's cool-downs) is remembered even where a stage turns errors into
 * strings (Discover, Fetch); `rethrow()` then raises it, so the run stops instead of carrying on without data.
 */
export function trapBlocks<T extends object>(source: T): { source: T; rethrow(): void } {
  let blocked: SourceBlockedError | SourceCoolingError | undefined;
  const wrapped = new Proxy(source, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const r = (v as (...a: unknown[]) => unknown).apply(target, args);
        if (r instanceof Promise) {
          return r.catch((err: unknown) => {
            if (isBlock(err)) blocked ??= err;
            throw err;
          });
        }
        return r;
      };
    },
  });
  return {
    source: wrapped,
    rethrow() {
      if (blocked) throw blocked;
    },
  };
}
