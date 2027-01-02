import "dotenv/config";
import { parseArgs } from "node:util";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { safeErrorSummary } from "../src/storage/safe-error";

const USAGE = "Usage: npm run ai:access -- --database <database> --organization <id> (--enable | --disable)";

function readArgs() {
  try {
    const { values } = parseArgs({
      options: {
        database: { type: "string" },
        organization: { type: "string" },
        enable: { type: "boolean" },
        disable: { type: "boolean" },
      },
    });
    const { database, organization, enable, disable } = values;
    return database && organization && Boolean(enable) !== Boolean(disable)
      ? { database, organizationId: organization, enabled: Boolean(enable) }
      : null;
  } catch {
    return null;
  }
}

// Approves an organization for AI features. Connects as the tables' owner (DATABASE_URL), because
// the API's logins may not write AiAccess. Approval sends the workspace's documents to Voyage AI.
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

async function main() {
  const args = readArgs();
  if (!args) throw USAGE;

  const [{ database }] = await db.$queryRaw<{ database: string }[]>`SELECT current_database()::text AS "database"`;
  if (database !== args.database) {
    throw `Refused: connected to "${database}", not "${args.database}". Nothing was changed.`;
  }

  const { organizationId, enabled } = args;
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  if (!organization) throw `No workspace ${organizationId} in ${database}. Nothing was changed.`;

  await db.aiAccess.upsert({ where: { organizationId }, create: { organizationId, enabled }, update: { enabled } });
  console.log(`AI access ${enabled ? "enabled" : "disabled"} for "${organization.name}" in ${database}.`);
}

main()
  .catch((error) => {
    // Strings are the refusals above; anything else may quote connection details.
    console.error(typeof error === "string" ? error : safeErrorSummary(error));
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
