import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

// The tables' owner, for test setup and cleanup that the app's own logins may not do (e.g. create
// a project outside a workspace transaction). Never widen the app's grants for a test instead.
// Storage integration suites: import it after switching to the isolated database.
export const adminDb = new PrismaClient({
  adapter: new PrismaPg(new Pool({ connectionString: process.env.DATABASE_URL, max: 3 })),
});
