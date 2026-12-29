import { prisma } from "../../db";
import type { IdentityProfile } from "./providers";

const normalizeEmail = (email: string) => email.trim().toLowerCase();

export async function resolveIdentityToUser(profile: IdentityProfile, providerName: string) {
  // 1. Check if identity already exists
  const existingIdentity = await prisma.identity.findUnique({
    where: {
      issuer_subject: {
        issuer: profile.issuer,
        subject: profile.subject
      }
    },
    include: {
      user: true
    }
  });

  if (existingIdentity) {
    return existingIdentity.user;
  }

  // An SSO account starts with a verified email (invitations rely on it), so only an
  // email the provider has verified may create one.
  if (!profile.emailVerified) {
    throw new Error("EMAIL_NOT_VERIFIED");
  }

  // Same form as password sign-up (auth/schema.ts), so one address is one account.
  const email = normalizeEmail(profile.email);

  // 2. Check if the email is already in use by a local user or another identity
  const existingUser = await prisma.user.findUnique({
    where: { email }
  });

  if (existingUser) {
    // DO NOT SILENTLY LINK!
    // The user must sign in with their password and connect from /account (linkIdentityToUser).
    throw new Error("ACCOUNT_EXISTS_REQUIRES_LINKING");
  }

  // 3. New User, New Identity
  const newUser = await prisma.user.create({
    data: {
      email,
      passwordHash: null, // SSO-only user, no local password
      emailVerifiedAt: new Date(),
      identities: {
        create: {
          provider: providerName,
          issuer: profile.issuer,
          subject: profile.subject
        }
      }
    }
  });

  return newUser;
}

// Connects a Google account to the signed-in user who asked for it.
export async function linkIdentityToUser(profile: IdentityProfile, providerName: string, userId: string): Promise<void> {
  const { issuer, subject } = profile;
  const existing = await prisma.identity.findUnique({ where: { issuer_subject: { issuer, subject } } });
  if (existing) {
    if (existing.userId !== userId) throw new Error("IDENTITY_IN_USE");
    return;
  }

  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!user.emailVerifiedAt || !profile.emailVerified) {
    throw new Error("EMAIL_NOT_VERIFIED");
  }
  // Same address only: otherwise someone who got into the account could attach their own Google
  // and keep access after a password reset.
  if (normalizeEmail(profile.email) !== user.email) {
    throw new Error("EMAIL_MISMATCH");
  }

  await prisma.identity.create({ data: { userId, provider: providerName, issuer, subject } });
}
