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
});
