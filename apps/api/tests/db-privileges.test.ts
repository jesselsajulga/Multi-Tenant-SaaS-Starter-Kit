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
  DocumentIndex: ['SELECT', 'UPDATE'],
  DocumentChunk: ['DELETE', 'INSERT', 'SELECT'],
  Subscription: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  UsageEvent: ['INSERT', 'SELECT'],
  // No access.
  AiAccess: [],
  EmailToken: [],
  Identity: [],
  Organization: [],
  OrganizationMember: [],
  OrganizationSsoConnection: [],
  Session: [],
  StripeEvent: [],
  UsageSyncLog: [],
  User: [],
  _prisma_migrations: [],
};

// What app_system (sign-in, authorization, billing, workspace deletion, worker) may do.
// Source: prisma/migrations/*_limited_database_logins. It bypasses RLS, so every grant here
// reaches all workspaces.
const EXPECTED_SYSTEM_PRIVILEGES: Record<string, string[]> = {
  AuditLog: ['INSERT', 'SELECT'],
  EmailToken: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  FeatureFlag: [],
  // Only the operator's script (the tables' owner) may approve an organization for AI.
  AiAccess: ['SELECT'],
  DocumentIndex: ['INSERT', 'SELECT', 'UPDATE'],
  // Document text: never readable by the login that bypasses RLS.
  DocumentChunk: [],
  File: ['DELETE', 'SELECT', 'UPDATE'],
  Folder: [],
  Identity: ['INSERT', 'SELECT'],
  Notification: ['INSERT', 'SELECT', 'UPDATE'],
  Organization: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  OrganizationInvitation: ['SELECT', 'UPDATE'],
  OrganizationMember: ['DELETE', 'INSERT', 'SELECT'],
  OrganizationSsoConnection: [],
  Project: ['SELECT'],
  Session: ['DELETE', 'INSERT', 'SELECT'],
  StorageCleanupJob: ['INSERT', 'SELECT', 'UPDATE'],
  StripeEvent: ['INSERT', 'SELECT'],
  Subscription: ['SELECT', 'UPDATE'],
  UsageEvent: ['SELECT'],
  UsageSyncLog: ['INSERT', 'SELECT', 'UPDATE'],
  User: ['INSERT', 'SELECT', 'UPDATE'],
  _prisma_migrations: [],
};

const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

describe('database role privileges', () => {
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

  it.each([
    ['app_user', EXPECTED_TABLE_PRIVILEGES],
    ['app_system', EXPECTED_SYSTEM_PRIVILEGES],
    // Nothing itself: a query that forgets SET LOCAL ROLE app_user fails.
    ['app_tenant', Object.fromEntries(Object.keys(EXPECTED_TABLE_PRIVILEGES).map((table) => [table, []]))],
  ])('grants %s exactly the expected table privileges', async (role, expected) => {
    const { rows } = await pool.query<{ table: string; privilege: string }>(
      `SELECT c.relname AS table, p AS privilege
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN unnest($1::text[]) AS p
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_table_privilege($2, c.oid, p)`,
      [PRIVILEGES, role]
    );
    const { rows: tables } = await pool.query<{ table: string }>(
      `SELECT c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'`
    );

    const actual: Record<string, string[]> = Object.fromEntries(tables.map(({ table }) => [table, []]));
    for (const { table, privilege } of rows) actual[table].push(privilege);
    for (const list of Object.values(actual)) list.sort();

    expect(actual).toEqual(expected);
  });

  it('gives no role column-only grants, which the table check cannot see', async () => {
    const { rows } = await pool.query(
      `SELECT r.rolname, a.attrelid::regclass::text AS table, a.attname
         FROM pg_attribute a, LATERAL aclexplode(a.attacl) g JOIN pg_roles r ON r.oid = g.grantee
        WHERE r.rolname IN ('app_user', 'app_tenant', 'app_system')`
    );
    expect(rows).toEqual([]);
  });

  it('cannot TRUNCATE the audit log, which would bypass RLS and its immutability trigger', async () => {
    await expect(asAppUser('TRUNCATE "AuditLog"')).rejects.toMatchObject({ code: '42501' });
  });

  it.each(['SELECT "id", "email" FROM "User"', 'SELECT "id", "name" FROM "Organization"'])(
    'cannot list other people or workspaces: %s',
    async (sql) => {
      await expect(asAppUser(sql)).rejects.toMatchObject({ code: '42501' });
    }
  );

  it.each(['User', 'Organization', 'OrganizationMember', 'Session', 'UsageSyncLog', 'StripeEvent', '_prisma_migrations'])(
    'cannot read %s',
    async (table) => {
      await expect(asAppUser(`SELECT 1 FROM "${table}" LIMIT 1`)).rejects.toMatchObject({ code: '42501' });
    }
  );
});

describe('the two logins the API connects with', () => {
  let tenant: Pool;
  let system: Pool;

  beforeAll(() => {
    tenant = new Pool({ connectionString: process.env.TENANT_DATABASE_URL, max: 1 });
    system = new Pool({ connectionString: process.env.SYSTEM_DATABASE_URL, max: 1 });
  });

  afterAll(async () => {
    await tenant.end();
    await system.end();
  });

  // Runs the statements on one connection, in a transaction that is always rolled back.
  async function run(pool: Pool, ...statements: string[]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const sql of statements) await client.query(sql);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  const denied = { code: '42501' };

  it('are limited: no superuser, role or database powers, and only app_system bypasses RLS', async () => {
    const { rows } = await system.query(
      `SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolinherit, rolbypassrls,
              ARRAY(SELECT roleid::regrole::text FROM pg_auth_members WHERE member = r.oid) AS "memberOf"
         FROM pg_roles r WHERE rolname IN ('app_system', 'app_tenant') ORDER BY rolname`
    );
    const limited = { rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolinherit: false };
    expect(rows).toEqual([
      { rolname: 'app_system', ...limited, rolbypassrls: true, memberOf: [] },
      { rolname: 'app_tenant', ...limited, rolbypassrls: false, memberOf: ['app_user'] },
    ]);
  });

  it('app_tenant reads workspace tables only as app_user, and leaving that role gains nothing', async () => {
    await expect(run(tenant, 'SELECT 1 FROM "Project"')).rejects.toMatchObject(denied);
    await expect(run(tenant, 'SET LOCAL ROLE app_user', 'SELECT 1 FROM "Project"')).resolves.toBeUndefined();
    for (const table of ['Project', 'User', 'Session']) {
      await expect(
        run(tenant, 'SET LOCAL ROLE app_user', 'RESET ROLE', `SELECT 1 FROM "${table}"`)
      ).rejects.toMatchObject(denied);
    }
    await expect(run(tenant, 'SET LOCAL ROLE app_system')).rejects.toMatchObject(denied);
  });

  it.each([
    'DELETE FROM "AuditLog"',
    'UPDATE "AuditLog" SET "action" = NULL',
    'TRUNCATE "AuditLog"',
    'ALTER TABLE "AuditLog" DISABLE TRIGGER ALL',
    'CREATE TABLE public.not_allowed (id int)',
    'SET LOCAL ROLE app_user',
  ])('app_system may not run: %s', async (sql) => {
    await expect(run(system, sql)).rejects.toMatchObject(denied);
  });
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

  it.each([
    ['User', { inviter: { select: { email: true } } }],
    ['Organization', { organization: { select: { name: true } } }],
  ])('a join to %s is refused', async (_table, select) => {
    await expect(getTenantPrisma(orgId).organizationInvitation.findMany({ select })).rejects.toThrow(
      /permission denied/i
    );
  });

  it('a join that would return every User column, password hash included, is refused', async () => {
    await expect(
      getTenantPrisma(orgId).organizationInvitation.findMany({ include: { inviter: true } })
    ).rejects.toThrow(/permission denied/i);
  });
});
