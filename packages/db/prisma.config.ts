import { defineConfig, env } from 'prisma/config';
import { loadEnv } from './src/env.ts';

loadEnv();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: env('DATABASE_URL') },
});
