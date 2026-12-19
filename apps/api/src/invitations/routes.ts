import type { FastifyInstance } from "fastify";
import { prisma, getUserPrisma } from "../db.js";
import { authenticateRequest } from "../auth/authenticate.js";
import { authorizeOrganizationAccess } from "../auth/authorize";
import { markEmailVerified } from "../auth/email-tokens";
import { createInvitationSchema, processInvitationSchema, verifyInvitationQuerySchema } from "./schema";
import crypto from "crypto";
import { createAuditLog } from "../audit/logger";
import { createNotification } from "../notifications/service";
import { tokenRouteRateLimit, invitationEmailRateLimit } from "../rate-limits";
import { sendEmail } from "../email/transport";
import { invitationEmail } from "../email/invitation";
import { safeErrorSummary } from "../storage/safe-error";

// Anyone can sign up with any address, so matching emails is not proof of ownership. In-app
// invitation access (inbox, notifications, accept/decline by id) needs a verified email:
// the verification link, a password reset, or a Google sign-in. Everyone else uses the
// emailed token link, which proves ownership by itself.
async function hasVerifiedEmail(userId: string): Promise<boolean> {
  return (await prisma.user.count({ where: { id: userId, emailVerifiedAt: { not: null } } })) > 0;
}

// Sent after the invitation is saved: a failure leaves it in place for a resend.
// Logs never carry the link (it grants acceptance) or the address.
async function emailInvitation(
  app: FastifyInstance,
  input: { to: string; workspaceName: string; inviterEmail: string; rawToken: string; expiresAt: Date }
): Promise<boolean> {
  const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
  try {
    await sendEmail({
      to: input.to,
      ...invitationEmail({
        workspaceName: input.workspaceName,
        inviterEmail: input.inviterEmail,
        acceptUrl: `${frontendUrl}/invitations/accept?token=${input.rawToken}`,
        expiresAt: input.expiresAt,
      }),
    });
    return true;
  } catch (err) {
    app.log.error({ err: safeErrorSummary(err) }, "Invitation email failed");
    return false;
  }
}

const EMAIL_VERIFICATION_REQUIRED = {
  error: "Open the invitation link sent to your email to respond to this invitation.",
  code: "EMAIL_VERIFICATION_REQUIRED",
};

// Inviting sends email in the owner's name, so the owner's own address must be real.
const VERIFY_BEFORE_INVITING = {
  error: "Verify your email address before inviting people.",
  code: "EMAIL_VERIFICATION_REQUIRED",
};

export async function invitationRoutes(app: FastifyInstance) {
  // POST /organizations/:organizationId/invitations
  app.post("/organizations/:organizationId/invitations", { config: { rateLimit: invitationEmailRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const { organizationId } = request.params as { organizationId: string };
    
    // Require OWNER role to invite
    const access = await authorizeOrganizationAccess(organizationId, auth.user.id, "OWNER");
    if (access.error || !access.tenantPrisma) {
      return reply.status(access.status).send({ error: access.error, code: access.code });
    }

    if (!auth.user.emailVerifiedAt) {
      return reply.status(403).send(VERIFY_BEFORE_INVITING);
    }

    const result = createInvitationSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "Invalid request data", details: result.error.flatten() });
    }

    const { email } = result.data;

    // Fetch organization name for notification copy
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true }
    });

    // Check if the user is already a member
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      const existingMembership = await prisma.organizationMember.findUnique({
        where: {
          organizationId_userId: {
            organizationId,
            userId: existingUser.id,
          }
        }
      });
      if (existingMembership) {
        return reply.status(409).send({ error: "User is already a member of this organization" });
      }
    }

    // Only a recipient with a verified email learns about the invitation in-app.
    const notifyRecipient = existingUser ? await hasVerifiedEmail(existingUser.id) : false;

    // Generate cryptographic token
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    // Set expiration to 7 days
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    try {
      // Create PENDING invitation via tenantPrisma (RLS enforced)
      const invitation = await access.tenantPrisma.$transaction(async (tx) => {
        const inv = await tx.organizationInvitation.create({
          data: {
            organizationId,
            email,
            inviterId: auth.user.id,
            tokenHash,
            role: "MEMBER", // Hardcoded as per decision
            status: "PENDING",
            expiresAt,
          }
        });

        await createAuditLog(tx, {
          organizationId,
          actorId: auth.user.id,
          actorSnapshot: { email: auth.user.email },
          action: "MEMBER_INVITED",
          resourceType: "OrganizationInvitation",
          resourceId: inv.id,
          metadata: { invitedEmail: email, role: "MEMBER" }
        });

        // If the invited user already exists, create in-app notification for the recipient
        // Uses root prisma because Notification is user-scoped (app.current_user_id), not tenant-scoped
        if (existingUser && notifyRecipient) {
          await createNotification(prisma, {
            userId: existingUser.id,
            type: "MEMBER_INVITATION",
            title: "Workspace Invitation",
            message: `${auth.user.email} has invited you to ${org?.name || "the workspace"}.`,
            invitationId: inv.id,
          });
        }

        return inv;
      });

      const emailSent = await emailInvitation(app, {
        to: email,
        workspaceName: org?.name || "a workspace",
        inviterEmail: auth.user.email,
        rawToken,
        expiresAt,
      });

      return reply.status(201).send({
        message: emailSent ? "Invitation sent successfully" : "Invitation created, but the email could not be sent",
        invitationId: invitation.id,
        emailSent
      });
    } catch (error: any) {
      // Handle the partial unique constraint P2002 explicitly
      if (error.code === "P2002") {
        return reply.status(409).send({ error: "A pending invitation already exists for this email" });
      }
      throw error;
    }
  });

  // GET /organizations/:organizationId/invitations
  app.get("/organizations/:organizationId/invitations", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const { organizationId } = request.params as { organizationId: string };
    
    // Both MEMBER and OWNER can view invitations
    const access = await authorizeOrganizationAccess(organizationId, auth.user.id);
    if (access.error || !access.tenantPrisma) {
      return reply.status(access.status).send({ error: access.error, code: access.code });
    }

    const invitations = await access.tenantPrisma.organizationInvitation.findMany({
      where: { organizationId },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        expiresAt: true,
        createdAt: true,
        inviter: {
          select: { email: true }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    return reply.status(200).send({ invitations });
  });

  // DELETE /organizations/:organizationId/invitations/:id
  app.delete("/organizations/:organizationId/invitations/:id", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const { organizationId, id } = request.params as { organizationId: string; id: string };
    
    // Require OWNER role to revoke
    const access = await authorizeOrganizationAccess(organizationId, auth.user.id, "OWNER");
    if (access.error || !access.tenantPrisma) {
      return reply.status(access.status).send({ error: access.error });
    }

    // Verify it exists in this tenant's scope
    const invitation = await access.tenantPrisma.organizationInvitation.findUnique({
      where: { id }
    });

    if (!invitation) {
      return reply.status(404).send({ error: "Invitation not found" });
    }

    // Look up org name for notification copy
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true }
    });

    const targetUser = await prisma.user.findUnique({
      where: { email: invitation.email },
      select: { id: true }
    });
    // Same rule as on invite: only a verified email learns about the invitation in-app.
    const notifyRecipient = targetUser ? await hasVerifiedEmail(targetUser.id) : false;

    try {
      const updated = await access.tenantPrisma.$transaction(async (tx) => {
        // Atomic conditional update to prevent double-revoke race conditions
        const result = await tx.organizationInvitation.updateMany({
          where: { id, status: "PENDING" },
          data: { status: "CANCELED" }
        });

        if (result.count === 0) {
          throw new Error("ALREADY_PROCESSED");
        }

        await createAuditLog(tx, {
          organizationId,
          actorId: auth.user.id,
          actorSnapshot: { email: auth.user.email },
          action: "MEMBER_INVITATION_REVOKED",
          resourceType: "OrganizationInvitation",
          resourceId: id,
          metadata: { invitedEmail: invitation.email }
        });

        // Mark recipient's existing invitation notifications as read
        await prisma.notification.updateMany({
          where: { invitationId: id, readAt: null },
          data: { readAt: new Date() }
        });

        if (targetUser && notifyRecipient) {
          await createNotification(prisma, {
            userId: targetUser.id,
            type: "WORKSPACE_INVITATION_REVOKED",
            title: "Invitation Revoked",
            message: `Your invitation to ${org?.name || "the workspace"} has been revoked by ${auth.user.email}.`,
            invitationId: id,
          });
        }

        return { id, email: invitation.email, status: "CANCELED" };
      });

      return reply.status(200).send({ message: "Invitation revoked", invitation: updated });
    } catch (err: any) {
      if (err.message === "ALREADY_PROCESSED") {
        return reply.status(409).send({ error: "Only PENDING invitations can be revoked" });
      }
      throw err;
    }
  });

  // POST /organizations/:organizationId/invitations/:id/resend
  // A new link and a fresh 7 days; the previous link stops working.
  app.post("/organizations/:organizationId/invitations/:id/resend", { config: { rateLimit: invitationEmailRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const { organizationId, id } = request.params as { organizationId: string; id: string };

    const access = await authorizeOrganizationAccess(organizationId, auth.user.id, "OWNER");
    if (access.error || !access.tenantPrisma) {
      return reply.status(access.status).send({ error: access.error, code: access.code });
    }

    if (!auth.user.emailVerifiedAt) {
      return reply.status(403).send(VERIFY_BEFORE_INVITING);
    }

    // RLS scopes this to the workspace: another workspace's invitation is not found.
    const invitation = await access.tenantPrisma.organizationInvitation.findUnique({ where: { id } });
    if (!invitation) {
      return reply.status(404).send({ error: "Invitation not found" });
    }

    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true }
    });

    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    try {
      // One raw transaction with the tenant RLS context, so the new link and its audit entry
      // commit together (tenantPrisma.$transaction would commit each write on its own).
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL ROLE app_user`;
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${organizationId}, TRUE)`;
        // Conditional update: an invitation accepted or revoked meanwhile is left alone.
        const result = await tx.organizationInvitation.updateMany({
          where: { id, status: "PENDING" },
          data: { tokenHash, expiresAt }
        });
        if (result.count === 0) {
          throw new Error("ALREADY_PROCESSED");
        }

        await createAuditLog(tx, {
          organizationId,
          actorId: auth.user.id,
          actorSnapshot: { email: auth.user.email },
          action: "MEMBER_INVITATION_RESENT",
          resourceType: "OrganizationInvitation",
          resourceId: id,
          metadata: { invitedEmail: invitation.email }
        });
      });
    } catch (err: any) {
      if (err.message === "ALREADY_PROCESSED") {
        return reply.status(409).send({ error: "Only PENDING invitations can be resent" });
      }
      throw err;
    }

    const emailSent = await emailInvitation(app, {
      to: invitation.email,
      workspaceName: org?.name || "a workspace",
      inviterEmail: auth.user.email,
      rawToken,
      expiresAt,
    });

    return reply.status(200).send({ message: emailSent ? "Invitation resent" : "New link created, but the email could not be sent", emailSent });
  });

  // GET /invitations/received (Recipient inbox query, user-scoped RLS)
  app.get("/invitations/received", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    if (!(await hasVerifiedEmail(auth.user.id))) {
      return reply.status(200).send({ invitations: [], emailVerificationRequired: true });
    }

    const userPrisma = getUserPrisma(auth.user.id, auth.user.email);

    const invitations = await userPrisma.organizationInvitation.findMany({
      where: {
        email: auth.user.email,
        status: "PENDING",
        expiresAt: { gt: new Date() }
      },
      select: {
        id: true,
        role: true,
        status: true,
        expiresAt: true,
        createdAt: true,
        organization: {
          select: {
            id: true,
            name: true,
          }
        },
        inviter: {
          select: {
            email: true,
          }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    return reply.status(200).send({ invitations });
  });

  // POST /invitations/:id/accept (Authenticated recipient in-app acceptance with atomic concurrency lock)
  app.post("/invitations/:id/accept", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    if (!(await hasVerifiedEmail(auth.user.id))) {
      return reply.status(403).send(EMAIL_VERIFICATION_REQUIRED);
    }

    const { id } = request.params as { id: string };

    const invitation = await prisma.organizationInvitation.findUnique({
      where: { id },
      include: {
        organization: {
          select: { name: true }
        }
      }
    });

    if (!invitation || invitation.email !== auth.user.email) {
      return reply.status(404).send({ error: "Invitation not found" });
    }

    if (invitation.status !== "PENDING") {
      return reply.status(409).send({ error: "Invitation is no longer pending" });
    }

    if (invitation.expiresAt < new Date()) {
      return reply.status(409).send({ error: "Invitation has expired" });
    }

    try {
      await prisma.$transaction(async (tx) => {
        // Atomic conditional update to prevent double-accept race conditions
        const result = await tx.organizationInvitation.updateMany({
          where: {
            id,
            email: auth.user.email,
            status: "PENDING",
            expiresAt: { gt: new Date() },
          },
          data: { status: "ACCEPTED" }
        });

        if (result.count === 0) {
          throw new Error("ALREADY_PROCESSED");
        }

        await tx.organizationMember.create({
          data: {
            organizationId: invitation.organizationId,
            userId: auth.user.id,
            role: invitation.role,
          }
        });

        await createAuditLog(tx, {
          organizationId: invitation.organizationId,
          actorId: auth.user.id,
          actorSnapshot: { email: auth.user.email },
          action: "MEMBER_JOINED",
          resourceType: "OrganizationMember",
          resourceId: auth.user.id,
          metadata: { invitationId: id }
        });

        // Mark recipient's associated notifications as read
        await tx.notification.updateMany({
          where: { userId: auth.user.id, invitationId: id, readAt: null },
          data: { readAt: new Date() }
        });

        // Dispatch acceptance notification to the inviter
        if (invitation.inviterId) {
          await createNotification(tx, {
            userId: invitation.inviterId,
            type: "WORKSPACE_INVITATION_ACCEPTED",
            title: "Invitation Accepted",
            message: `${auth.user.email} has accepted your invitation to ${invitation.organization.name}.`,
            invitationId: id,
          });
        }
      });

      return reply.status(200).send({ message: "Invitation accepted successfully" });
    } catch (error: any) {
      if (error.message === "ALREADY_PROCESSED") {
        return reply.status(409).send({ error: "Invitation is no longer pending or has expired" });
      }
      if (error.code === "P2002") {
        return reply.status(409).send({ error: "You are already a member of this organization" });
      }
      return reply.status(500).send({ error: "Failed to accept invitation" });
    }
  });

  // POST /invitations/:id/decline (Authenticated recipient in-app decline)
  app.post("/invitations/:id/decline", async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    if (!(await hasVerifiedEmail(auth.user.id))) {
      return reply.status(403).send(EMAIL_VERIFICATION_REQUIRED);
    }

    const { id } = request.params as { id: string };

    const invitation = await prisma.organizationInvitation.findUnique({
      where: { id }
    });

    if (!invitation || invitation.email !== auth.user.email) {
      return reply.status(404).send({ error: "Invitation not found" });
    }

    if (invitation.status !== "PENDING") {
      return reply.status(409).send({ error: "Invitation is no longer pending" });
    }

    if (invitation.expiresAt < new Date()) {
      return reply.status(409).send({ error: "Invitation has expired" });
    }

    try {
      await prisma.$transaction(async (tx) => {
        const result = await tx.organizationInvitation.updateMany({
          where: {
            id,
            email: auth.user.email,
            status: "PENDING",
            expiresAt: { gt: new Date() },
          },
          data: { status: "REJECTED" }
        });

        if (result.count === 0) {
          throw new Error("ALREADY_PROCESSED");
        }

        await createAuditLog(tx, {
          organizationId: invitation.organizationId,
          actorId: auth.user.id,
          actorSnapshot: { email: auth.user.email },
          action: "MEMBER_INVITATION_DECLINED",
          resourceType: "OrganizationInvitation",
          resourceId: id,
          metadata: { invitedEmail: auth.user.email }
        });

        await tx.notification.updateMany({
          where: { userId: auth.user.id, invitationId: id, readAt: null },
          data: { readAt: new Date() }
        });
      });

      return reply.status(200).send({ message: "Invitation declined" });
    } catch (error: any) {
      if (error.message === "ALREADY_PROCESSED") {
        return reply.status(409).send({ error: "Invitation is no longer pending or has expired" });
      }
      return reply.status(500).send({ error: "Failed to decline invitation" });
    }
  });

  // POST /invitations/accept (Legacy / email-token based endpoint)
  app.post("/invitations/accept", { config: { rateLimit: tokenRouteRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const result = processInvitationSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "Invalid request data", details: result.error.flatten() });
    }

    const { token } = result.data;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    const invitation = await prisma.organizationInvitation.findUnique({
      where: { tokenHash },
      include: {
        organization: {
          select: { name: true }
        }
      }
    });

    if (!invitation) {
      return reply.status(404).send({ error: "Invitation not found or invalid" });
    }

    if (invitation.status !== "PENDING") {
      return reply.status(409).send({ error: "Invitation is no longer pending" });
    }

    if (invitation.expiresAt < new Date()) {
      return reply.status(409).send({ error: "Invitation has expired" });
    }

    if (invitation.email !== auth.user.email) {
      return reply.status(403).send({ error: "Invitation email does not match authenticated user" });
    }

    // Check if already a member
    const existingMembership = await prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: {
          organizationId: invitation.organizationId,
          userId: auth.user.id,
        }
      }
    });

    if (existingMembership) {
      return reply.status(409).send({ error: "You are already a member of this organization" });
    }

    // Atomic transaction
    try {
      await prisma.$transaction(async (tx) => {
        const result = await tx.organizationInvitation.updateMany({
          where: { id: invitation.id, status: "PENDING" },
          data: { status: "ACCEPTED" }
        });

        if (result.count === 0) {
          throw new Error("ALREADY_PROCESSED");
        }

        await tx.organizationMember.create({
          data: {
            organizationId: invitation.organizationId,
            userId: auth.user.id,
            role: "MEMBER" // as per phase 4.2.1 hardcoding, invitations grant MEMBER
          }
        });

        // The link was emailed to this user's own address, so opening it proves they own it.
        await markEmailVerified(tx, auth.user);

        await createAuditLog(tx, {
          organizationId: invitation.organizationId,
          actorId: auth.user.id,
          actorSnapshot: { email: auth.user.email },
          action: "MEMBER_JOINED",
          resourceType: "OrganizationMember",
          resourceId: auth.user.id,
          metadata: { invitationId: invitation.id }
        });

        await tx.notification.updateMany({
          where: { userId: auth.user.id, invitationId: invitation.id, readAt: null },
          data: { readAt: new Date() }
        });

        if (invitation.inviterId) {
          await createNotification(tx, {
            userId: invitation.inviterId,
            type: "WORKSPACE_INVITATION_ACCEPTED",
            title: "Invitation Accepted",
            message: `${auth.user.email} has accepted your invitation to ${invitation.organization.name}.`,
            invitationId: invitation.id,
          });
        }
      });

      return reply.status(200).send({ message: "Invitation accepted successfully" });
    } catch (error: any) {
      if (error.message === "ALREADY_PROCESSED") {
        return reply.status(409).send({ error: "Invitation is no longer pending or has expired" });
      }
      return reply.status(500).send({ error: "Failed to accept invitation" });
    }
  });

  // POST /invitations/reject (Legacy / email-token based endpoint)
  app.post("/invitations/reject", { config: { rateLimit: tokenRouteRateLimit } }, async (request, reply) => {
    const auth = await authenticateRequest(request);
    if (!auth) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const result = processInvitationSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: "Invalid request data", details: result.error.flatten() });
    }

    const { token } = result.data;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    const invitation = await prisma.organizationInvitation.findUnique({
      where: { tokenHash }
    });

    if (!invitation) {
      return reply.status(404).send({ error: "Invitation not found or invalid" });
    }

    if (invitation.status !== "PENDING") {
      return reply.status(409).send({ error: "Invitation is no longer pending" });
    }

    if (invitation.expiresAt < new Date()) {
      return reply.status(409).send({ error: "Invitation has expired" });
    }

    if (invitation.email !== auth.user.email) {
      return reply.status(403).send({ error: "Invitation email does not match authenticated user" });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const rej = await tx.organizationInvitation.update({
        where: { id: invitation.id },
        data: { status: "REJECTED" },
        select: { id: true, status: true }
      });

      await createAuditLog(tx, {
        organizationId: invitation.organizationId,
        actorId: auth.user.id,
        actorSnapshot: { email: auth.user.email },
        action: "MEMBER_INVITATION_DECLINED",
        resourceType: "OrganizationInvitation",
        resourceId: invitation.id,
        metadata: { invitedEmail: auth.user.email }
      });

      await tx.notification.updateMany({
        where: { userId: auth.user.id, invitationId: invitation.id, readAt: null },
        data: { readAt: new Date() }
      });

      return rej;
    });

    return reply.status(200).send({ message: "Invitation rejected", invitation: updated });
  });

  // GET /invitations/verify (Public endpoint to verify invitation status before acceptance)
  app.get("/invitations/verify", { config: { rateLimit: tokenRouteRateLimit } }, async (request, reply) => {
    const parseResult = verifyInvitationQuerySchema.safeParse(request.query);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: "Invalid or missing invitation token",
        details: parseResult.error.flatten(),
      });
    }

    const { token } = parseResult.data;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    const invitation = await prisma.organizationInvitation.findUnique({
      where: { tokenHash },
      select: {
        status: true,
        expiresAt: true,
        organization: {
          select: {
            name: true,
          },
        },
      },
    });

    if (!invitation) {
      return reply.status(404).send({
        status: "INVALID",
        error: "Invitation not found or invalid",
      });
    }

    const organizationName = invitation.organization?.name || "Workspace";

    // Check expiration if it was still pending
    if (invitation.status === "PENDING" && invitation.expiresAt < new Date()) {
      return reply.status(200).send({
        status: "EXPIRED",
        organizationName,
      });
    }

    // Map internal CANCELED status to external REVOKED
    if (invitation.status === "CANCELED") {
      return reply.status(200).send({
        status: "REVOKED",
        organizationName,
      });
    }

    // Return status: PENDING, ACCEPTED, or REJECTED
    return reply.status(200).send({
      status: invitation.status,
      organizationName,
    });
  });
}

