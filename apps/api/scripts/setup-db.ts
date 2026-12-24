import 'dotenv/config';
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

async function setLogin(role: 'app_tenant' | 'app_system', setting: string) {
  const value = process.env[setting];
  if (!value) throw new Error(`${setting} is not set`);
  const url = new URL(value);
  if (url.username !== role || !url.password) {
    throw new Error(`${setting} must use the login ${role} and a password`);
  }

  // Role commands take no parameters, so the server quotes the password.
  const [{ sql }] = await prisma.$queryRaw<{ sql: string }[]>`
    SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', ${role}::text, ${decodeURIComponent(url.password)}::text) AS sql`;
  try {
    await prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role}; END IF;
      END $$;`);
    // Keeps the password out of the server's log, whether the statement succeeds or fails.
    await prisma.$transaction([
      prisma.$executeRawUnsafe("SET LOCAL log_statement = 'none'"),
      prisma.$executeRawUnsafe("SET LOCAL log_min_error_statement = 'panic'"),
      prisma.$executeRawUnsafe("SET LOCAL log_min_duration_statement = -1"),
      prisma.$executeRawUnsafe(sql),
    ]);
  } catch {
    // The driver's error can quote the statement, which holds the password.
    throw new Error(`Could not set up the login ${role}; DATABASE_URL must be a superuser`);
  }
}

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

  // The API's two logins: this sets their passwords, the migrations set what they may do.
  await setLogin('app_tenant', 'TENANT_DATABASE_URL');
  await setLogin('app_system', 'SYSTEM_DATABASE_URL');

  // Table privileges belong to the migrations (least privilege, see
  // prisma/migrations/*_least_privilege_app_user). Never grant ALL here: it would give
  // app_user TRUNCATE and every column of every existing table, whatever runs first.
  console.log('Database roles are ready. Run `npx prisma migrate deploy` to apply its privileges.');
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : 'Database setup failed');
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
