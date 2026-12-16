import type { FastifyInstance } from "fastify";
import { stripe, getStripeWebhookSecret } from "../stripe/client";
import { prisma } from "../db";
import { safeErrorSummary } from "../storage/safe-error";

export async function webhookRoutes(app: FastifyInstance) {
  // Use config to enable raw body specifically for this route
  app.post("/webhooks/stripe", { config: { rawBody: true } }, async (request, reply) => {
    const signature = request.headers["stripe-signature"];

    if (!signature) {
      return reply.status(400).send({ error: "Missing stripe-signature header" });
    }

    const rawBody = (request as any).rawBody;

    if (!rawBody) {
      return reply.status(400).send({ error: "Missing raw body" });
    }

    const webhookSecret = getStripeWebhookSecret();

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        rawBody,
        signature,
        webhookSecret
      );
    } catch (err: any) {
      // Signature verification failed
      app.log.warn({ err: safeErrorSummary(err) }, "Webhook signature verification failed");
      return reply.status(400).send({ error: "Webhook signature verification failed" });
    }

    // Successfully verified!
    app.log.info(`Received verified Stripe webhook event: ${event.type} [${event.id}]`);

    try {
      // The timeout covers one Stripe API call made while the row lock is held.
      await prisma.$transaction(async (tx) => {
        // 1. Idempotency Check
        await tx.stripeEvent.create({
          data: {
            id: event.id,
            type: event.type,
          },
        });

        // 2. Subscription Synchronization
        if (
          event.type === "customer.subscription.created" ||
          event.type === "customer.subscription.updated" ||
          event.type === "customer.subscription.deleted"
        ) {
          const eventSubscription = event.data.object;
          const customerId =
            typeof eventSubscription.customer === "string" ? eventSubscription.customer : eventSubscription.customer.id;

          // Lock the customer's row, so deliveries for one customer apply one after another.
          const [existingSub] = await tx.$queryRaw<{ id: string; stripeSubscriptionId: string | null }[]>`
            SELECT "id", "stripeSubscriptionId" FROM "Subscription"
            WHERE "stripeCustomerId" = ${customerId}
            FOR UPDATE
          `;

          if (!existingSub) {
            app.log.warn(`No local subscription found for Stripe customer ${customerId}`);
            return;
          }

          // Stripe does not deliver events in order, so the event's copy can be older than
          // one already applied. Store the subscription as Stripe holds it now instead.
          const subscription = await stripe.subscriptions.retrieve(eventSubscription.id, {}, { timeout: 10_000 });

          // A late event for a subscription that has ended must not replace the current one.
          const ended = subscription.status === "canceled" || subscription.status === "incomplete_expired";
          if (existingSub.stripeSubscriptionId && existingSub.stripeSubscriptionId !== subscription.id && ended) {
            app.log.info(`Ignored event ${event.id} for ended subscription ${subscription.id}`);
            return;
          }

          // Since API version 2025-03-31, the billing period is on each subscription item.
          const firstItem = subscription.items.data[0];
          await tx.subscription.update({
            where: { id: existingSub.id },
            data: {
              stripeSubscriptionId: subscription.id,
              status: subscription.status,
              currentPeriodEnd: firstItem ? new Date(firstItem.current_period_end * 1000) : null,
              plan: firstItem?.price?.id ?? null,
            },
          });
          app.log.info(`Synchronized subscription for customer ${customerId}`);
        }
      }, { timeout: 20_000 });
    } catch (err: any) {
      if (err.code === "P2002") {
        app.log.info(`Stripe webhook event ${event.id} already processed`);
        return reply.status(200).send({ received: true, duplicate: true });
      }
      // Database and Stripe errors can carry connection or request details. A 500 makes
      // Stripe retry the event; its row was rolled back with everything else.
      app.log.error({ err: safeErrorSummary(err) }, "Failed to process Stripe webhook");
      return reply.status(500).send({ error: "Internal Server Error" });
    }

    return reply.status(200).send({ received: true });
  });
}
