import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import type { FastifyInstance } from 'fastify';

const { createCustomer, createCheckout, createPortal } = vi.hoisted(() => ({
  createCustomer: vi.fn(),
  createCheckout: vi.fn(async (_input: { customer: string }) => ({ url: 'https://stripe.test/checkout' })),
  createPortal: vi.fn(async (_input: { customer: string }) => ({ url: 'https://stripe.test/portal' })),
}));
vi.mock('../src/stripe/client', () => ({
  stripe: {
    customers: { create: createCustomer },
    checkout: { sessions: { create: createCheckout } },
    billingPortal: { sessions: { create: createPortal } },
  },
  getStripeWebhookSecret: () => 'whsec_test_offline_only',
}));

import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { adminDb } from './admin-db';
import { createTestUser, createTestOrg } from './test-utils';

// An owner's billing pages read and create the subscription under row-level security, so the
// database also limits them to the workspace. Here the login that bypasses it refuses to help.
describe('Billing routes use the workspace login for subscriptions', () => {
  let app: FastifyInstance;
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let orgId: string;

  const call = (method: 'get' | 'post', path: string, body?: object) =>
    request(app.server)[method](`/organizations/${orgId}/billing/${path}`).set('Cookie', owner.cookies).send(body);

  beforeAll(async () => {
    vi.stubEnv('STRIPE_PRICE_PRO', 'price_test');
    app = buildApp();
    await app.ready();
    owner = await createTestUser(app, 'billing-rls');
  });

  beforeEach(async () => {
    orgId = (await createTestOrg(app, owner.cookies, 'Billing RLS')).organization.id;
    createCustomer.mockReset().mockImplementation(async () => ({ id: `cus_${orgId}` }));
    createCheckout.mockClear();
    createPortal.mockClear();
    for (const method of ['findUnique', 'create'] as const) {
      vi.spyOn(prisma.subscription, method).mockRejectedValue(new Error('used the system login'));
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.close();
  });

  it('checkout saves a new customer, then reuses it', async () => {
    expect((await call('post', 'checkout', { plan: 'pro' })).body).toEqual({ url: 'https://stripe.test/checkout' });
    expect((await call('post', 'checkout', { plan: 'pro' })).status).toBe(200);

    expect(createCustomer).toHaveBeenCalledTimes(1);
    expect(createCheckout.mock.calls.map(([input]) => input.customer)).toEqual([`cus_${orgId}`, `cus_${orgId}`]);
    const saved = await adminDb.subscription.findUniqueOrThrow({ where: { organizationId: orgId } });
    expect(saved.stripeCustomerId).toBe(`cus_${orgId}`);
  });

  it('checkout uses the customer that a simultaneous checkout saved first', async () => {
    createCustomer.mockImplementationOnce(async () => {
      await adminDb.subscription.create({ data: { organizationId: orgId, stripeCustomerId: `cus_first_${orgId}` } });
      return { id: `cus_second_${orgId}` };
    });

    expect((await call('post', 'checkout', { plan: 'pro' })).status).toBe(200);
    expect(createCheckout.mock.calls[0][0].customer).toBe(`cus_first_${orgId}`);
  });

  it('portal and subscription pages read it', async () => {
    expect((await call('post', 'portal')).status).toBe(400);
    expect((await call('get', 'subscription')).body).toEqual({ subscription: null });

    await adminDb.subscription.create({ data: { organizationId: orgId, stripeCustomerId: `cus_${orgId}`, plan: 'pro' } });

    expect((await call('post', 'portal')).body).toEqual({ url: 'https://stripe.test/portal' });
    expect(createPortal.mock.calls[0][0].customer).toBe(`cus_${orgId}`);
    expect((await call('get', 'subscription')).body.subscription).toMatchObject({ plan: 'pro' });
  });
});
