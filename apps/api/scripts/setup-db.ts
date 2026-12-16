import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set");
}

const pool = new Pool({ connectionString });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  console.log('Setting up database roles for RLS...');

  // Create app_user if it doesn't exist
  await prisma.$executeRawUnsafe(`
    DO $$ 
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_user') THEN 
        CREATE ROLE app_user; 
      END IF;
    END $$;
  `);

  // Table privileges belong to the migrations (least privilege, see
  // prisma/migrations/*_least_privilege_app_user). Never grant ALL here: it would give
  // app_user TRUNCATE and every column of every existing table, whatever runs first.
  console.log('Role app_user is ready. Run `npx prisma migrate deploy` to apply its privileges.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
