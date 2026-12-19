import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { getTenantPrisma } from '../src/db';
import { createTestUser, createTestOrg } from './test-utils';

// What app_user (the role every tenant- and user-scoped query runs as) may do, per table.
// Source: prisma/migrations/*_least_privilege_app_user. A new table fails this test until
// it is added here on purpose, with the grant its migration gives.
const EXPECTED_TABLE_PRIVILEGES: Record<string, string[]> = {
  AuditLog: ['INSERT', 'SELECT'],
  FeatureFlag: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  File: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  Folder: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  Notification: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  OrganizationInvitation: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  Project: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  StorageCleanupJob: ['INSERT'],
  Subscription: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  UsageEvent: ['INSERT', 'SELECT'],
  // Column grants only (below).
  Organization: [],
  User: [],
  // No access.
  EmailToken: [],
  Identity: [],
  OrganizationMember: [],
  OrganizationSsoConnection: [],
  Session: [],
  StripeEvent: [],
  UsageSyncLog: [],
  _prisma_migrations: [],
};

const EXPECTED_COLUMN_SELECT: Record<string, string[]> = {
  Organization: ['id', 'name'],
  User: ['email', 'id'],
};

const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

describe('app_user database privileges', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  });

  afterAll(async () => {
    await pool.end();
  });

  // Runs `sql` as app_user in a transaction that is always rolled back.
  async function asAppUser(sql: string) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE app_user');
      return await client.query(sql);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  it('grants exactly the expected table privileges', async () => {
    const { rows } = await pool.query<{ table: string; privilege: string }>(
      `SELECT c.relname AS table, p AS privilege
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN unnest($1::text[]) AS p
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_table_privilege('app_user', c.oid, p)`,
      [PRIVILEGES]
    );
    const { rows: tables } = await pool.query<{ table: string }>(
      `SELECT c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'`
    );

    const actual: Record<string, string[]> = Object.fromEntries(tables.map(({ table }) => [table, []]));
    for (const { table, privilege } of rows) actual[table].push(privilege);
    for (const list of Object.values(actual)) list.sort();

    expect(actual).toEqual(EXPECTED_TABLE_PRIVILEGES);
  });

  it('grants SELECT on only the joined columns of User and Organization', async () => {
    const { rows } = await pool.query<{ table: string; column: string }>(
      `SELECT c.relname AS table, a.attname AS column
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('app_user', c.oid, a.attnum, 'SELECT')
        ORDER BY 1, 2`,
      [Object.keys(EXPECTED_COLUMN_SELECT)]
    );

    const actual: Record<string, string[]> = { Organization: [], User: [] };
    for (const { table, column } of rows) actual[table].push(column);

    expect(actual).toEqual(EXPECTED_COLUMN_SELECT);
  });

  it('cannot TRUNCATE the audit log, which would bypass RLS and its immutability trigger', async () => {
    await expect(asAppUser('TRUNCATE "AuditLog"')).rejects.toMatchObject({ code: '42501' });
  });

  it('cannot read password hashes, but can read the joined user columns', async () => {
    await expect(asAppUser('SELECT "passwordHash" FROM "User" LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    await expect(asAppUser('SELECT * FROM "User" LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    await expect(asAppUser('SELECT "id", "email" FROM "User" LIMIT 1')).resolves.toBeDefined();
  });

  it.each(['OrganizationMember', 'Session', 'UsageSyncLog', 'StripeEvent', '_prisma_migrations'])(
    'cannot read %s',
    async (table) => {
      await expect(asAppUser(`SELECT 1 FROM "${table}" LIMIT 1`)).rejects.toMatchObject({ code: '42501' });
    }
  );
});

describe('Prisma queries under app_user', () => {
  let app: FastifyInstance;
  let orgId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    const owner = await createTestUser(app, 'privilege-owner');
    orgId = (await createTestOrg(app, owner.cookies, 'Privilege Org')).organization.id;
    const res = await request(app.server)
      .post(`/organizations/${orgId}/invitations`)
      .set('Cookie', owner.cookies)
      .send({ email: `privilege-invitee-${Date.now()}@example.com` });
    expect(res.status).toBe(201);
  });

  afterAll(async () => {
    await app.close();
  });

  it('a join that selects the granted columns works', async () => {
    const invitations = await getTenantPrisma(orgId).organizationInvitation.findMany({
      select: { inviter: { select: { email: true } }, organization: { select: { name: true } } },
    });

    expect(invitations).toHaveLength(1);
    expect(invitations[0].inviter.email).toMatch(/privilege-owner/);
    expect(invitations[0].organization.name).toMatch(/Privilege Org/);
  });

  it('a join that would return every User column, password hash included, is refused', async () => {
    await expect(
      getTenantPrisma(orgId).organizationInvitation.findMany({ include: { inviter: true } })
    ).rejects.toThrow(/permission denied/i);
  });
});
