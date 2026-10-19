// Loads the repo-root .env; a fresh clone has none yet, so fall back to .env.example,
// which holds only the local docker-compose defaults. Never logs values.
export function loadEnv(): void {
  const root = new URL('../../../', import.meta.url);
  try {
    process.loadEnvFile(new URL('.env', root));
  } catch {
    process.loadEnvFile(new URL('.env.example', root));
  }
}
