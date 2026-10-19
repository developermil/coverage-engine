import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/client/client.ts';
import { loadEnv } from './env.ts';

export { loadEnv };
export type { PrismaClient };

export function createDb(): PrismaClient {
  loadEnv();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set (.env or .env.example)');
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
}
