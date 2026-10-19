import { defineConfig, env } from 'prisma/config';

// Prisma 7 no longer reads .env itself. A fresh clone has no .env yet, so fall back
// to .env.example, which holds only the local docker-compose defaults.
const root = new URL('../../', import.meta.url);
try {
  process.loadEnvFile(new URL('.env', root));
} catch {
  process.loadEnvFile(new URL('.env.example', root));
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: env('DATABASE_URL') },
});
