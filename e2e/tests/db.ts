import crypto from "node:crypto";
import pg from "pg";
import { verifyTestTarget, E2E_BUCKET } from "../scripts/guard.mjs";

// Direct database access for what the UI cannot do in tests (reading an emailed token).
// Same guard as the test API: only ever the marked e2e database.
async function withTestDatabase<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const url = process.env.E2E_DATABASE_URL;
  const refusal = await verifyTestTarget(url, E2E_BUCKET);
  if (refusal) throw new Error(refusal);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

// A pending invitation whose raw token the test knows, as if read from the invitation email.
export async function createInvitation(input: {
  organizationId: string;
  email: string;
  inviterEmail: string;
}): Promise<string> {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const result = await withTestDatabase((client) =>
    client.query(
      `INSERT INTO "OrganizationInvitation"
         (id, "organizationId", email, "inviterId", "tokenHash", role, status, "expiresAt", "updatedAt")
       SELECT gen_random_uuid()::text, $1, $2, u.id, $3, 'MEMBER', 'PENDING',
              now() + interval '1 day', now()
       FROM "User" u WHERE u.email = $4`,
      [input.organizationId, input.email, tokenHash, input.inviterEmail]
    )
  );
  if (result.rowCount !== 1) throw new Error(`invitation insert matched no inviter (${input.inviterEmail})`);
  return token;
}

// For tests that need a verified user but are not about verification.
export async function markEmailVerified(email: string): Promise<void> {
  const result = await withTestDatabase((client) =>
    client.query(`UPDATE "User" SET "emailVerifiedAt" = now() WHERE email = $1`, [email])
  );
  if (result.rowCount !== 1) throw new Error(`no user ${email}`);
}

// Google cannot be contacted in tests: the state a successful connection leaves behind.
export async function connectGoogle(email: string): Promise<void> {
  const result = await withTestDatabase((client) =>
    client.query(
      `INSERT INTO "Identity" (id, "userId", provider, issuer, subject, "updatedAt")
       SELECT gen_random_uuid()::text, id, 'google', 'https://accounts.google.com', gen_random_uuid()::text, now()
       FROM "User" WHERE email = $1`,
      [email]
    )
  );
  if (result.rowCount !== 1) throw new Error(`no user ${email}`);
}

// Approval has no screen: an operator does it with `npm run ai:access`.
export async function approveForAi(organizationId: string): Promise<void> {
  await withTestDatabase((client) =>
    client.query(`INSERT INTO "AiAccess" ("organizationId", "updatedAt") VALUES ($1, now())`, [organizationId])
  );
}
