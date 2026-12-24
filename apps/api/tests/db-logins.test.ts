import { inspect } from 'node:util';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { assertLimitedLogins, prisma, tenantDb } from '../src/db';
import { onDatabaseOf } from './db-urls';

const currentLogin = (client: typeof prisma) =>
  client.$queryRaw<{ login: string; database: string }[]>`
    SELECT session_user::text AS login, current_database()::text AS database`;

describe('database logins', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('workspace and system queries use separate limited logins, both on the test database', async () => {
    const database = new URL(process.env.DATABASE_URL!).pathname.slice(1);
    expect(await currentLogin(tenantDb)).toEqual([{ login: 'app_tenant', database }]);
    expect(await currentLogin(prisma)).toEqual([{ login: 'app_system', database }]);
  });

  it('accepts the two limited logins', async () => {
    await expect(assertLimitedLogins()).resolves.toBeUndefined();
  });

  it.each([
    ['a superuser', 'TENANT_DATABASE_URL', 'DATABASE_URL'],
    ['a superuser', 'SYSTEM_DATABASE_URL', 'DATABASE_URL'],
    ['the other login', 'TENANT_DATABASE_URL', 'SYSTEM_DATABASE_URL'],
    // Not a superuser: only its name gives it away, like a hosted database's owner login.
    ['the other login', 'SYSTEM_DATABASE_URL', 'TENANT_DATABASE_URL'],
  ])('refuses %s in %s', async (_login, name, source) => {
    vi.stubEnv(name, process.env[source]!);
    vi.resetModules();
    const db = await import('../src/db');
    try {
      const error = await db.assertLimitedLogins().catch((e: unknown) => e);
      // What the startup log keeps of it must still say which setting is wrong.
      const { safeErrorSummary } = await import('../src/storage/safe-error');
      expect(JSON.stringify(safeErrorSummary(error))).toContain(name);
    } finally {
      await db.disconnectDatabases();
    }
  });

  it.each(['TENANT_DATABASE_URL', 'SYSTEM_DATABASE_URL'])('does not fall back to DATABASE_URL without %s', async (name) => {
    vi.stubEnv(name, '');
    vi.resetModules();
    await expect(import('../src/db')).rejects.toThrow(`${name} is not set`);
  });

  it('never repeats a malformed address, which may hold a password', () => {
    let error: unknown;
    try { onDatabaseOf('postgresql://app_tenant:hunter2/x@host:1/dev', 'postgresql://root:x@host:2/test'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error)).not.toContain('hunter2');
  });

  it('moves a login onto the test database, whatever database its own address names', () => {
    expect(
      onDatabaseOf('postgresql://app_tenant:p%40ss@dev-host:1/dev', 'postgresql://root:x@test-host:2/test?schema=public')
    ).toBe('postgresql://app_tenant:p%40ss@test-host:2/test?schema=public');
  });
});
