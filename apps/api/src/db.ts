import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from "./generated/prisma/client";
import { SafeMessageError } from "./storage/safe-error";

// DATABASE_URL (the tables' owner) is for migrations and setup only: no fallback to it here.
function connect(name: "TENANT_DATABASE_URL" | "SYSTEM_DATABASE_URL") {
  const connectionString = process.env[name];
  if (!connectionString) throw new Error(`${name} is not set`);
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

// Workspace data. Can do nothing until the transaction runs SET LOCAL ROLE app_user.
export const tenantDb = connect("TENANT_DATABASE_URL");
// System work (sign-in, authorization, billing, workspace deletion, worker): bypasses RLS.
export const prisma = connect("SYSTEM_DATABASE_URL");

// Startup check: a login with more power than intended would silently undo tenant isolation.
// The name matters too: a hosted database's owner is often not a superuser.
export async function assertLimitedLogins() {
  for (const [name, client, login, bypassesRls] of [
    ["TENANT_DATABASE_URL", tenantDb, "app_tenant", false],
    ["SYSTEM_DATABASE_URL", prisma, "app_system", true],
  ] as const) {
    const [role] = await client.$queryRaw<{ login: string; superuser: boolean; bypassesRls: boolean }[]>`
      SELECT rolname::text AS "login", rolsuper AS "superuser", rolbypassrls AS "bypassesRls"
      FROM pg_roles WHERE rolname = session_user`;
    if (role?.login !== login || role.superuser || role.bypassesRls !== bypassesRls) {
      throw new SafeMessageError(`${name} must connect as ${login}, as npm run db:setup prepares it`);
    }
  }
}

export async function disconnectDatabases() {
  await Promise.all([tenantDb.$disconnect(), prisma.$disconnect()]);
}

export function getTenantPrisma(tenantId: string) {
  // One transaction, as app_user in this workspace: everything in `run` commits together or not at all.
  const inTenant = <T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    tenantDb.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL ROLE app_user;`;
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, TRUE)`;
      return run(tx);
    });

  return tenantDb.$extends({
    // Prisma's own $transaction would run each call through the wrapper below, committing it separately.
    client: { $transaction: inTenant },
    query: {
      $allModels: {
        async $allOperations({ model, operation, args }) {
          return inTenant((tx) => (tx as any)[model][operation](args));
        },
      },
    },
  });
}

export function getUserPrisma(userId: string, userEmail: string) {
  return tenantDb.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args }) {
          return tenantDb.$transaction(async (tx) => {
            // Drop privileges for this transaction so RLS applies
            await tx.$executeRaw`SET LOCAL ROLE app_user;`;
            await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, TRUE);`;
            await tx.$executeRaw`SELECT set_config('app.current_user_email', ${userEmail}, TRUE);`;
            await tx.$executeRaw`SELECT set_config('app.current_tenant_id', '', TRUE);`;
            return (tx as any)[model][operation](args);
          });
        },
      },
    },
  });
}

