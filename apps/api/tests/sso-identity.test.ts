import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/db';
import { resolveIdentityToUser } from '../src/auth/sso/sso';
import { hashPassword } from '../src/auth/password';

const profile = (email: string, emailVerified = true) => ({
  issuer: 'https://accounts.google.com',
  subject: `sub-${randomUUID()}`,
  email,
  emailVerified,
});

describe('SSO identity resolution', () => {
  it('refuses to create an account for an email the provider has not verified', async () => {
    const email = `unverified-${randomUUID()}@example.com`;

    await expect(resolveIdentityToUser(profile(email, false), 'google')).rejects.toThrow('EMAIL_NOT_VERIFIED');
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });

  it('stores the email lowercased, like password sign-up', async () => {
    const id = randomUUID();

    const user = await resolveIdentityToUser(profile(`  Mixed.Case-${id}@Example.COM `), 'google');

    expect(user.email).toBe(`mixed.case-${id}@example.com`);
  });

  it('matches an existing password account whatever the case of the SSO email', async () => {
    const id = randomUUID();
    await prisma.user.create({
      data: { email: `local-${id}@example.com`, passwordHash: await hashPassword('StrongPassword123!') },
    });

    await expect(resolveIdentityToUser(profile(`LOCAL-${id}@EXAMPLE.com`), 'google')).rejects.toThrow(
      'ACCOUNT_EXISTS_REQUIRES_LINKING'
    );
    expect(await prisma.user.count({ where: { email: { contains: id, mode: 'insensitive' } } })).toBe(1);
  });

  it('signs an existing identity back in', async () => {
    const first = profile(`returning-${randomUUID()}@example.com`);
    const created = await resolveIdentityToUser(first, 'google');

    const again = await resolveIdentityToUser(first, 'google');

    expect(again.id).toBe(created.id);
  });
});
