import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import type { FastifyInstance } from 'fastify';

vi.mock('../src/email/transport', () => ({
  sendEmail: vi.fn(async () => {}),
  assertEmailConfigured: () => {},
}));

import { sendEmail } from '../src/email/transport';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { createTestUser, createTestOrg } from './test-utils';

const sent = vi.mocked(sendEmail);
const tokenFrom = (text: string) => /invitations\/accept\?token=([a-f0-9]+)/.exec(text)?.[1];

describe('Invitation emails', () => {
  let app: FastifyInstance;
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let orgId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    owner = await createTestUser(app, 'email-owner');
    orgId = (await createTestOrg(app, owner.cookies, 'Email Org')).organization.id;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    sent.mockReset();
    sent.mockResolvedValue(undefined);
  });

  const invite = (email: string) =>
    request(app.server).post(`/organizations/${orgId}/invitations`).set('Cookie', owner.cookies).send({ email });
  const verify = (token: string) => request(app.server).get(`/invitations/verify?token=${token}`);

  describe('creating an invitation', () => {
    it('emails the invited address a working accept link', async () => {
      const email = `invitee-${Date.now()}@example.com`;
      const res = await invite(email);

      expect(res.status).toBe(201);
      expect(res.body.emailSent).toBe(true);
      expect(sent).toHaveBeenCalledTimes(1);
      const message = sent.mock.calls[0][0];
      expect(message.to).toBe(email);
      expect(message.subject).toContain('Email Org');

      const token = tokenFrom(message.text);
      expect(token).toBeDefined();
      expect(message.html).toContain(token);
      const check = await verify(token!);
      expect(check.body.status).toBe('PENDING');
    });

    it('keeps the invitation when the email fails, says so, and logs no link', async () => {
      sent.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:1025'));
      const logs = [vi.spyOn(app.log, 'info'), vi.spyOn(app.log, 'warn'), vi.spyOn(app.log, 'error')];
      const email = `fail-${Date.now()}@example.com`;

      const res = await invite(email);

      expect(res.status).toBe(201);
      expect(res.body.emailSent).toBe(false);
      expect(await prisma.organizationInvitation.count({ where: { organizationId: orgId, email } })).toBe(1);
      const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
      expect(logged).not.toContain('token=');
      expect(logged).not.toContain(email);
      logs.forEach((spy) => spy.mockRestore());
    });

    it('never logs the accept link, in any environment', async () => {
      const info = vi.spyOn(app.log, 'info');
      await invite(`nolog-${Date.now()}@example.com`);
      expect(JSON.stringify(info.mock.calls)).not.toContain('invitations/accept?token=');
      info.mockRestore();
    });
  });

  describe('revoking an invitation', () => {
    const revoke = (id: string) =>
      request(app.server).delete(`/organizations/${orgId}/invitations/${id}`).set('Cookie', owner.cookies);

    async function invited() {
      const email = `revoke-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;
      const id = (await invite(email)).body.invitationId as string;
      sent.mockClear();
      return { id, email };
    }

    it('emails the invited address once, even without an account', async () => {
      const { id, email } = await invited();

      const res = await revoke(id);

      expect(res.status).toBe(200);
      expect(res.body.emailSent).toBe(true);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0][0].to).toBe(email);
      expect(sent.mock.calls[0][0].subject).toMatch(/^Your invitation to Email Org.* was revoked$/);

      expect((await revoke(id)).status).toBe(409);
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('still revokes when the email fails, says so, and logs no address', async () => {
      const { id, email } = await invited();
      sent.mockRejectedValueOnce(new Error(`550 rejected ${email}`));
      const logs = [vi.spyOn(app.log, 'info'), vi.spyOn(app.log, 'warn'), vi.spyOn(app.log, 'error')];

      const res = await revoke(id);

      expect(res.status).toBe(200);
      expect(res.body.emailSent).toBe(false);
      expect((await prisma.organizationInvitation.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELED');
      const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
      expect(logs[2]).toHaveBeenCalled();
      expect(logged).not.toContain(email);
      expect(logged).not.toContain('token=');
      logs.forEach((spy) => spy.mockRestore());
    });

    it('still revokes and emails when old notifications cannot be updated', async () => {
      const { id } = await invited();
      const failure = vi.spyOn(prisma.notification, 'updateMany').mockRejectedValueOnce(new Error('db down'));

      const res = await revoke(id);

      expect(res.status).toBe(200);
      expect(res.body.emailSent).toBe(true);
      expect(failure).toHaveBeenCalled();
      failure.mockRestore();
    });

    it('sends nothing for an expired invitation: its link is already dead', async () => {
      const { id } = await invited();
      await prisma.organizationInvitation.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });

      const res = await revoke(id);

      expect(res.status).toBe(200);
      expect(res.body.emailSent).toBe(false);
      expect(sent).not.toHaveBeenCalled();
    });
  });

  describe('resending an invitation', () => {
    const resend = (id: string, cookies = owner.cookies, org = orgId) =>
      request(app.server).post(`/organizations/${org}/invitations/${id}/resend`).set('Cookie', cookies);

    async function invited() {
      const email = `resend-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;
      const res = await invite(email);
      const token = tokenFrom(sent.mock.calls[0][0].text)!;
      sent.mockClear();
      return { id: res.body.invitationId as string, email, token };
    }

    it('sends a new link, retires the old one and restarts the 7 days', async () => {
      const { id, email, token: oldToken } = await invited();
      await prisma.organizationInvitation.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });

      const res = await resend(id);

      expect(res.status).toBe(200);
      expect(res.body.emailSent).toBe(true);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0][0].to).toBe(email);
      const newToken = tokenFrom(sent.mock.calls[0][0].text)!;
      expect(newToken).not.toBe(oldToken);
      expect((await verify(newToken)).body.status).toBe('PENDING');
      expect((await verify(oldToken)).status).toBe(404);

      const row = await prisma.organizationInvitation.findUniqueOrThrow({ where: { id } });
      const days = (row.expiresAt.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThanOrEqual(7);
      expect(await prisma.auditLog.count({ where: { action: 'MEMBER_INVITATION_RESENT', resourceId: id } })).toBe(1);
    });

    it('only owners can resend', async () => {
      const { id } = await invited();
      const member = await createTestUser(app, 'resend-member');
      await prisma.organizationMember.create({ data: { organizationId: orgId, userId: member.userId, role: 'MEMBER' } });

      expect((await resend(id, member.cookies)).status).toBe(403);
      expect(sent.mock.calls.filter(([message]) => tokenFrom(message.text))).toEqual([]);
    });

    it("cannot resend another workspace's invitation", async () => {
      const { id } = await invited();
      const otherOwner = await createTestUser(app, 'resend-other');
      const otherOrg = (await createTestOrg(app, otherOwner.cookies, 'Other Org')).organization.id;

      expect((await resend(id, otherOwner.cookies, otherOrg)).status).toBe(404);
      expect(sent.mock.calls.filter(([message]) => tokenFrom(message.text))).toEqual([]);
    });

    it('only pending invitations can be resent', async () => {
      const { id } = await invited();
      await request(app.server).delete(`/organizations/${orgId}/invitations/${id}`).set('Cookie', owner.cookies).expect(200);

      expect((await resend(id)).status).toBe(409);
      expect(sent.mock.calls.filter(([message]) => tokenFrom(message.text))).toEqual([]);
    });
  });
});
