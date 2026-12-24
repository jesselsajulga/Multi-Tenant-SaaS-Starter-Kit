import type { FastifyBaseLogger } from "fastify";
import { prisma } from "../db.js";
import { safeErrorSummary } from "../storage/safe-error";

export type NotificationType =
  | "WORKSPACE_INVITATION_ACCEPTED"
  | "WORKSPACE_MEMBER_REMOVED"
  | "WORKSPACE_DELETED";

export interface CreateNotificationInput {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  invitationId?: string | null;
}

/**
 * Dispatches a user notification inside a Prisma transaction or client.
 */
export async function createNotification(
  tx: any,
  input: CreateNotificationInput
) {
  return tx.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title,
      message: input.message,
      invitationId: input.invitationId || null,
    },
  });
}

export interface DispatchWorkspaceDeletedInput {
  organizationId: string;
  workspaceName: string;
  ownerEmail: string;
  recipientUserIds: string[];
}

/**
 * Dispatches WORKSPACE_DELETED notifications to all members post-commit.
 * Uses Promise.allSettled to ensure that a failure for one recipient does not fail the others.
 */
export async function dispatchWorkspaceDeletedNotifications(
  prismaClient: any,
  input: DispatchWorkspaceDeletedInput,
  logger?: any
) {
  const { workspaceName, ownerEmail, recipientUserIds } = input;

  if (!recipientUserIds || recipientUserIds.length === 0) {
    return [];
  }

  const results = await Promise.allSettled(
    recipientUserIds.map((userId) =>
      createNotification(prismaClient, {
        userId,
        type: "WORKSPACE_DELETED",
        title: "Workspace deleted",
        message: `The workspace "${workspaceName}" has been deleted by ${ownerEmail}.`,
      })
    )
  );

  results.forEach((res, index) => {
    if (res.status === "rejected") {
      const err = res.reason;
      const targetUserId = recipientUserIds[index];
      if (logger) {
        logger.error(
          { err, targetUserId, organizationId: input.organizationId },
          `Failed to deliver WORKSPACE_DELETED notification to user ${targetUserId}`
        );
      }
    }
  });

  return results;
}

// Title, and the sentence: "{actor} {verb} {item} {preposition} {container}."
const ACTIVITY = {
  PROJECT_CREATED: { title: "Project created", noun: "project", verb: "created", preposition: "in" },
  PROJECT_DELETED: { title: "Project deleted", noun: "project", verb: "deleted", preposition: "from" },
  FOLDER_CREATED: { title: "Folder created", noun: "folder", verb: "created", preposition: "in" },
  FOLDER_DELETED: { title: "Folder deleted", noun: "folder", verb: "deleted", preposition: "from" },
  FILE_UPLOADED: { title: "File uploaded", noun: "file", verb: "uploaded", preposition: "to" },
  FILE_DELETED: { title: "File deleted", noun: "file", verb: "deleted", preposition: "from" },
};

export type ActivityType = keyof typeof ACTIVITY;

const GROUPING_WINDOW = "10 minutes";

/**
 * Tells every other workspace member about something that was just done. Call it after the
 * action has committed: it never throws, so it cannot fail the action.
 * Uses the root client: RLS lets app_user write only its own notifications.
 */
export async function notifyActivity(
  log: FastifyBaseLogger,
  input: {
    type: ActivityType;
    organizationId: string;
    actor: { id: string; email: string };
    itemName: string;
    /** Where it happened; left out for project events, which happen in the workspace. */
    projectId?: string;
  }
): Promise<void> {
  const { type, organizationId, actor, itemName, projectId } = input;
  const { title, noun, verb, preposition } = ACTIVITY[type];
  const groupKey = `${type}:${actor.id}:${projectId ?? organizationId}`;

  try {
    const container = projectId
      ? await prisma.project.findFirst({ where: { id: projectId, organizationId }, select: { name: true } })
      : await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
    if (!container) return; // deleted in the meantime

    const one = noun === "file" ? `"${itemName}"` : `the ${noun} "${itemName}"`;
    // "{actor} {verb} " + what + " {preposition} {container}."
    const before = `${actor.email} ${verb} `;
    const after = ` ${preposition} ${container.name}.`;

    await prisma.$transaction(async (tx) => {
      // Files finishing together must count up one row, not each add their own.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${groupKey}, 0))`;

      const members = await tx.organizationMember.findMany({
        where: { organizationId, userId: { not: actor.id } },
        select: { userId: true },
      });
      // One statement for everyone: it keeps the lock short, and a row read at this moment is
      // left alone (its owner gets a new one below). Prisma stores createdAt in UTC.
      const grouped = await tx.$queryRaw<{ userId: string }[]>`
        UPDATE "Notification"
        SET "itemCount" = "itemCount" + 1,
            "message" = ${before}::text || ("itemCount" + 1) || ${` ${noun}s${after}`}::text
        WHERE "userId" = ANY(${members.map((member) => member.userId)})
          AND "groupKey" = ${groupKey}
          AND "readAt" IS NULL
          AND "createdAt" > (now() AT TIME ZONE 'UTC') - ${GROUPING_WINDOW}::interval
        RETURNING "userId"
      `;
      const told = new Set(grouped.map((row) => row.userId));
      await tx.notification.createMany({
        data: members
          .filter((member) => !told.has(member.userId))
          .map((member) => ({ userId: member.userId, type, title, message: before + one + after, groupKey })),
      });
    });
  } catch (err) {
    log.error({ err: safeErrorSummary(err), type, organizationId }, "Activity notification failed");
  }
}
