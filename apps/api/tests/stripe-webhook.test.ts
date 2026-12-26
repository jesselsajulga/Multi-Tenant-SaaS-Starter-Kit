import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

// A real Stripe client (signatures are computed offline) at the app's pinned API version,
// with the calls that would reach Stripe replaced. No secret key or network is used.
const { WEBHOOK_SECRET, retrieveSubscription, createCustomer } = vi.hoisted(() => ({
  WEBHOOK_SECRET: 'whsec_test_offline_only',
  retrieveSubscription: vi.fn(),
  createCustomer: vi.fn(),
}));

vi.mock('../src/stripe/client', async () => {
  const { default: Stripe } = await import('stripe');
  const stripe = new Stripe('sk_test_offline_only', { apiVersion: '2026-07-29.dahlia' });
  Object.assign(stripe.subscriptions, { retrieve: retrieveSubscription });
  Object.assign(stripe.customers, { create: createCustomer });
  return { stripe, getStripeWebhookSecret: () => WEBHOOK_SECRET };
});

import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { stripe } from '../src/stripe/client';
import { createTestUser, createTestOrg } from './test-utils';
import { adminDb } from './admin-db';

const PERIOD_END = 1_800_000_000;

// Shaped like API version 2026-07-29.dahlia: the billing period lives on each item,
// and the subscription itself has no current_period_end.
function subscription(id: string, customer: string, status: string) {
  return {
    id,
    object: 'subscription',
    customer,
    status,
    items: {
      object: 'list',
      data: [
        {
          id: `si_${id}`,
          object: 'subscription_item',
          current_period_start: PERIOD_END - 2_592_000,
          current_period_end: PERIOD_END,
          price: { id: 'price_pro_test', object: 'price' },
        },
      ],
    },
  };
}

describe('Stripe webhook', () => {
  let app: FastifyInstance;
  let orgId: string;
  let customerId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    customerId = `cus_test_${randomUUID()}`;
    const org = await prisma.organization.create({ data: { name: `Webhook Org ${customerId}` } });
    orgId = org.id;
    await adminDb.subscription.create({ data: { organizationId: orgId, stripeCustomerId: customerId } });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    retrieveSubscription.mockReset();
    await prisma.organization.delete({ where: { id: orgId } });
  });

  async function deliver(type: string, object: unknown, eventId = `evt_${randomUUID()}`) {
    const payload = JSON.stringify({
      id: eventId,
      object: 'event',
      api_version: '2026-07-29.dahlia',
      created: Math.floor(Date.now() / 1000),
      type,
      data: { object },
    });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    return request(app.server)
      .post('/webhooks/stripe')
      .set('stripe-signature', signature)
      .set('Content-Type', 'application/json')
      .send(payload);
  }

  const stored = () => prisma.subscription.findUniqueOrThrow({ where: { organizationId: orgId } });

  it('syncs a subscription event at the pinned API version', async () => {
    const sub = subscription('sub_current', customerId, 'active');
    retrieveSubscription.mockResolvedValue(sub);

    const res = await deliver('customer.subscription.updated', sub);

    expect(res.status).toBe(200);
    const row = await stored();
    expect(row.status).toBe('active');
    expect(row.stripeSubscriptionId).toBe('sub_current');
    expect(row.plan).toBe('price_pro_test');
    expect(row.currentPeriodEnd?.getTime()).toBe(PERIOD_END * 1000);
  });

  it('a stale event delivered late cannot restore a cancelled subscription', async () => {
    const canceled = subscription('sub_current', customerId, 'canceled');
    // Stripe's current state, whatever the event says.
    retrieveSubscription.mockResolvedValue(canceled);

    expect((await deliver('customer.subscription.deleted', canceled)).status).toBe(200);
    // The older "active" update arrives after the deletion.
    const res = await deliver('customer.subscription.updated', subscription('sub_current', customerId, 'active'));

    expect(res.status).toBe(200);
    expect(retrieveSubscription).toHaveBeenLastCalledWith('sub_current', {}, { timeout: 10_000 });
    expect((await stored()).status).toBe('canceled');
  });

  it('a late event for an ended subscription does not replace the current one', async () => {
    const current = subscription('sub_new', customerId, 'active');
    retrieveSubscription.mockResolvedValue(current);
    await deliver('customer.subscription.created', current);

    const old = subscription('sub_old', customerId, 'canceled');
    retrieveSubscription.mockResolvedValue(old);
    const res = await deliver('customer.subscription.deleted', old);

    expect(res.status).toBe(200);
    const row = await stored();
    expect(row.stripeSubscriptionId).toBe('sub_new');
    expect(row.status).toBe('active');
  });

  it('acknowledges a redelivered event without applying it twice', async () => {
    const sub = subscription('sub_current', customerId, 'active');
    retrieveSubscription.mockResolvedValue(sub);
    const eventId = `evt_${randomUUID()}`;

    expect((await deliver('customer.subscription.updated', sub, eventId)).status).toBe(200);
    const again = await deliver('customer.subscription.updated', sub, eventId);

    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(retrieveSubscription).toHaveBeenCalledTimes(1);
  });

  it('a Stripe failure returns 500 for a retry, records nothing and logs no error text', async () => {
    const errorSpy = vi.spyOn(app.log, 'error');
    retrieveSubscription.mockRejectedValue(
      Object.assign(new Error('Connection to api.stripe.com failed for key sk_live_SECRET_VALUE'), {
        type: 'StripeConnectionError',
      })
    );
    const eventId = `evt_${randomUUID()}`;

    const res = await deliver('customer.subscription.updated', subscription('sub_current', customerId, 'active'), eventId);

    expect(res.status).toBe(500);
    expect(await prisma.stripeEvent.count({ where: { id: eventId } })).toBe(0);
    expect(errorSpy).toHaveBeenCalled();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('SECRET_VALUE');
  });

  it('rejects a bad signature without echoing the verification error', async () => {
    const res = await request(app.server)
      .post('/webhooks/stripe')
      .set('stripe-signature', 't=1,v1=bad')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ id: 'evt_x', type: 'customer.subscription.updated', data: { object: {} } }));

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Webhook signature verification failed');
  });
});

describe('Billing routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('logs a Stripe failure during checkout without its message', async () => {
    vi.stubEnv('STRIPE_PRICE_PRO', 'price_pro_test');
    const owner = await createTestUser(app, 'billing-owner');
    const orgId = (await createTestOrg(app, owner.cookies, 'Billing Org')).organization.id;
    createCustomer.mockRejectedValue(new Error('Invalid API key provided: sk_live_SECRET_VALUE'));
    const errorSpy = vi.spyOn(app.log, 'error');

    const res = await request(app.server)
      .post(`/organizations/${orgId}/billing/checkout`)
      .set('Cookie', owner.cookies)
      .send({ plan: 'pro' });

    expect(res.status).toBe(500);
    expect(errorSpy).toHaveBeenCalled();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('SECRET_VALUE');
  });
});
