import { and, eq, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import type Stripe from "stripe";
import { db } from "../../db";
import {
  billingHistory,
  customerSubscriptions,
  organizations,
  stripeWebhookEvents,
  subscriptionPlans,
} from "../../db/schema";
import { env } from "../../lib/env";
import {
  getInvoicePaidAt,
  getInvoiceSubscriptionId,
  getLegacyChargeInvoiceId,
  getPaymentIntentId,
  getSubscriptionPeriod,
  stripeObjectId,
} from "../../lib/stripe-webhook";
import { isEntitledStatus } from "../../lib/subscription-status";
import { stripe } from "../../services/stripe.service";

const webhooksRouter = new Hono();

async function findPlanByPriceId(priceId: string | undefined) {
  if (!priceId) return null;
  const [monthly] = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.stripePriceIdMonthly, priceId))
    .limit(1);
  if (monthly) return monthly;

  const [yearly] = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.stripePriceIdYearly, priceId))
    .limit(1);
  return yearly ?? null;
}

async function findSubscriptionForEvent(params: {
  stripeSubscriptionId?: string | null;
  stripeCustomerId?: string | null;
  organizationId?: number | null;
}) {
  if (params.stripeSubscriptionId) {
    const [bySub] = await db
      .select()
      .from(customerSubscriptions)
      .where(eq(customerSubscriptions.stripeSubscriptionId, params.stripeSubscriptionId))
      .limit(1);
    if (bySub) return bySub;
  }

  if (params.organizationId) {
    const [byOrg] = await db
      .select()
      .from(customerSubscriptions)
      .where(eq(customerSubscriptions.organizationId, params.organizationId))
      .limit(1);
    if (byOrg) return byOrg;
  }

  if (params.stripeCustomerId) {
    const [byCustomer] = await db
      .select()
      .from(customerSubscriptions)
      .where(eq(customerSubscriptions.stripeCustomerId, params.stripeCustomerId))
      .limit(1);
    if (byCustomer) return byCustomer;
  }

  return null;
}

function isStaleEvent(
  existingLastEventAt: Date | null | undefined,
  eventCreatedSeconds: number | undefined,
): boolean {
  if (!existingLastEventAt || !eventCreatedSeconds) return false;
  return new Date(eventCreatedSeconds * 1000).getTime() < existingLastEventAt.getTime();
}

export async function handleCheckoutComplete(
  session: Stripe.Checkout.Session,
): Promise<string | null> {
  if (!stripe) return null;

  const meta = session.metadata ?? {};
  const orgIdRaw = meta.organization_id ?? meta.organizationId;
  const planIdRaw = meta.plan_id ?? meta.planId;
  const stripeSubId = stripeObjectId(session.subscription);
  const stripeCustomerId = stripeObjectId(session.customer);

  if (!orgIdRaw || !stripeSubId) {
    return null;
  }

  const organizationId = Number.parseInt(orgIdRaw, 10);
  if (Number.isNaN(organizationId)) return null;

  const subscription = await stripe.subscriptions.retrieve(stripeSubId);
  const period = getSubscriptionPeriod(subscription);
  const priceId = subscription.items.data[0]?.price?.id;
  const matchedPlan = await findPlanByPriceId(priceId);
  const resolvedPlanId = matchedPlan?.id ?? (planIdRaw ? Number.parseInt(planIdRaw, 10) : null);
  const planName = matchedPlan?.name ?? meta.plan_name ?? meta.planName ?? null;

  const existing = await findSubscriptionForEvent({
    stripeSubscriptionId: subscription.id,
    stripeCustomerId,
    organizationId,
  });

  const payload = {
    organizationId,
    planId: resolvedPlanId,
    stripeSubscriptionId: subscription.id,
    stripeCustomerId,
    status: subscription.status,
    currentPeriodStart: period.start,
    currentPeriodEnd: period.end,
    cancelAtPeriodEnd: subscription.cancel_at_period_end ?? false,
    trialStart: subscription.trial_start ? new Date(subscription.trial_start * 1000) : null,
    trialEnd: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
    updatedAt: new Date(),
  };

  if (existing) {
    await db
      .update(customerSubscriptions)
      .set(payload)
      .where(eq(customerSubscriptions.id, existing.id));
  } else {
    await db.insert(customerSubscriptions).values(payload);
  }

  await db
    .update(organizations)
    .set({
      ...(planName ? { planName } : {}),
      subscriptionStatus: subscription.status,
      stripeCustomerId,
      stripeSubscriptionId: subscription.id,
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, organizationId));

  return planName;
}

async function handleSubscriptionUpdate(subscription: Stripe.Subscription, eventCreated?: number) {
  const stripeCustomerId = stripeObjectId(subscription.customer);
  const meta = subscription.metadata ?? {};
  const orgIdRaw = meta.organization_id ?? meta.organizationId;
  const organizationId = orgIdRaw ? Number.parseInt(orgIdRaw, 10) : null;

  const existing = await findSubscriptionForEvent({
    stripeSubscriptionId: subscription.id,
    stripeCustomerId,
    organizationId: organizationId && !Number.isNaN(organizationId) ? organizationId : null,
  });

  if (!existing) {
    return;
  }

  if (isStaleEvent(existing.lastStripeEventCreatedAt, eventCreated)) {
    return;
  }

  const priceId = subscription.items.data[0]?.price?.id;
  const plan = await findPlanByPriceId(priceId);
  const period = getSubscriptionPeriod(subscription);

  await db
    .update(customerSubscriptions)
    .set({
      stripeSubscriptionId: subscription.id,
      ...(stripeCustomerId ? { stripeCustomerId } : {}),
      ...(plan ? { planId: plan.id } : {}),
      status: subscription.status,
      ...(period.start ? { currentPeriodStart: period.start } : {}),
      ...(period.end ? { currentPeriodEnd: period.end } : {}),
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      canceledAt: subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : null,
      trialStart: subscription.trial_start ? new Date(subscription.trial_start * 1000) : null,
      trialEnd: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
      ...(eventCreated ? { lastStripeEventCreatedAt: new Date(eventCreated * 1000) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(customerSubscriptions.id, existing.id));

  await db
    .update(organizations)
    .set({
      subscriptionStatus: subscription.status,
      ...(plan && isEntitledStatus(subscription.status) ? { planName: plan.name } : {}),
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, existing.organizationId));
}

async function handleSubscriptionDeleted(subscription: Stripe.Subscription, eventCreated?: number) {
  const stripeCustomerId = stripeObjectId(subscription.customer);
  const existing = await findSubscriptionForEvent({
    stripeSubscriptionId: subscription.id,
    stripeCustomerId,
  });

  if (!existing || isStaleEvent(existing.lastStripeEventCreatedAt, eventCreated)) {
    return;
  }

  await db
    .update(customerSubscriptions)
    .set({
      status: "canceled",
      canceledAt: new Date(),
      cancelAtPeriodEnd: false,
      scheduledPlanName: null,
      scheduledBillingCycle: null,
      scheduledChangeAt: null,
      ...(eventCreated ? { lastStripeEventCreatedAt: new Date(eventCreated * 1000) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(customerSubscriptions.id, existing.id));

  await db
    .update(organizations)
    .set({
      subscriptionStatus: "canceled",
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, existing.organizationId));
}

async function upsertBillingHistory(params: {
  subscriptionId: number;
  invoice: Stripe.Invoice;
  status: "paid" | "failed";
  amount: number;
  paidAt: Date | null;
}) {
  const invoiceData = params.invoice as unknown as Record<string, unknown>;
  const invoiceId = stripeObjectId(params.invoice.id);
  const paymentIntentId = getPaymentIntentId(invoiceData);
  const createdSec =
    typeof invoiceData.created === "number" ? invoiceData.created : Math.floor(Date.now() / 1000);
  const invoiceUrl =
    typeof invoiceData.hosted_invoice_url === "string" ? invoiceData.hosted_invoice_url : null;
  const invoicePdf = typeof invoiceData.invoice_pdf === "string" ? invoiceData.invoice_pdf : null;
  const description =
    typeof invoiceData.description === "string"
      ? invoiceData.description
      : params.status === "paid"
        ? "Invoice for subscription"
        : "Failed payment for subscription";
  const currency = (
    typeof invoiceData.currency === "string" ? invoiceData.currency : "usd"
  ).toLowerCase();

  if (invoiceId) {
    await db
      .insert(billingHistory)
      .values({
        subscriptionId: params.subscriptionId,
        stripeInvoiceId: invoiceId,
        stripePaymentIntentId: paymentIntentId,
        amount: params.amount,
        currency,
        status: params.status,
        invoiceDate: new Date(createdSec * 1000),
        paidAt: params.paidAt,
        invoiceUrl,
        invoicePdf,
        description,
      })
      .onConflictDoUpdate({
        target: billingHistory.stripeInvoiceId,
        set: {
          status: params.status,
          amount: params.amount,
          ...(params.paidAt ? { paidAt: params.paidAt } : {}),
          ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
          ...(invoiceUrl ? { invoiceUrl } : {}),
          ...(invoicePdf ? { invoicePdf } : {}),
        },
      });
    return;
  }

  await db.insert(billingHistory).values({
    subscriptionId: params.subscriptionId,
    stripePaymentIntentId: paymentIntentId,
    amount: params.amount,
    currency,
    status: params.status,
    invoiceDate: new Date(createdSec * 1000),
    paidAt: params.paidAt,
    invoiceUrl,
    invoicePdf,
    description,
  });
}

async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const stripeSubscriptionId = getInvoiceSubscriptionId(invoice);
  const stripeCustomerId = stripeObjectId(invoice.customer);

  const subscription = await findSubscriptionForEvent({
    stripeSubscriptionId,
    stripeCustomerId,
  });
  if (!subscription) return;

  const invoiceData = invoice as unknown as { amount_paid?: number };
  await upsertBillingHistory({
    subscriptionId: subscription.id,
    invoice,
    status: "paid",
    amount: invoiceData.amount_paid ?? 0,
    paidAt: getInvoicePaidAt(invoice),
  });

  if (subscription.status !== "active") {
    await db
      .update(customerSubscriptions)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(customerSubscriptions.id, subscription.id));
  }
}

async function handleInvoiceFailed(invoice: Stripe.Invoice) {
  const stripeSubscriptionId = getInvoiceSubscriptionId(invoice);
  const stripeCustomerId = stripeObjectId(invoice.customer);

  const subscription = await findSubscriptionForEvent({
    stripeSubscriptionId,
    stripeCustomerId,
  });
  if (!subscription) return;

  const invoiceData = invoice as unknown as { amount_due?: number };
  await upsertBillingHistory({
    subscriptionId: subscription.id,
    invoice,
    status: "failed",
    amount: invoiceData.amount_due ?? 0,
    paidAt: null,
  });

  await db
    .update(customerSubscriptions)
    .set({ status: "past_due", updatedAt: new Date() })
    .where(eq(customerSubscriptions.id, subscription.id));
}

async function markBillingRecordStatus(
  chargeOrDispute: unknown,
  nextStatus: "refunded" | "disputed",
) {
  const paymentIntentId = getPaymentIntentId(chargeOrDispute);
  if (paymentIntentId) {
    const [byPi] = await db
      .select({ id: billingHistory.id })
      .from(billingHistory)
      .where(eq(billingHistory.stripePaymentIntentId, paymentIntentId))
      .limit(1);
    if (byPi) {
      await db
        .update(billingHistory)
        .set({ status: nextStatus })
        .where(eq(billingHistory.id, byPi.id));
      return;
    }
  }

  const legacyInvoiceId = getLegacyChargeInvoiceId(chargeOrDispute);
  if (legacyInvoiceId) {
    await db
      .update(billingHistory)
      .set({ status: nextStatus })
      .where(eq(billingHistory.stripeInvoiceId, legacyInvoiceId));
  }
}

export async function processStripeWebhookEvent(
  event: Stripe.Event,
): Promise<"processed" | "duplicate"> {
  await db
    .insert(stripeWebhookEvents)
    .values({
      eventId: event.id,
      eventType: event.type,
      stripeCreatedAt: event.created ? new Date(event.created * 1000) : null,
      status: "received",
    })
    .onConflictDoNothing();

  const [claimed] = await db
    .update(stripeWebhookEvents)
    .set({
      status: "processing",
      attempts: sql`${stripeWebhookEvents.attempts} + 1`,
      lastError: null,
    })
    .where(
      and(
        eq(stripeWebhookEvents.eventId, event.id),
        ne(stripeWebhookEvents.status, "processed"),
        ne(stripeWebhookEvents.status, "processing"),
      ),
    )
    .returning({ eventId: stripeWebhookEvents.eventId });

  if (!claimed) {
    return "duplicate";
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode === "subscription") {
          await handleCheckoutComplete(session);
        }
        break;
      }

      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdate(subscription, event.created);
        break;
      }

      case "customer.subscription.deleted": {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionDeleted(subscription, event.created);
        break;
      }

      case "invoice.payment_succeeded":
      case "invoice.paid": {
        const invoice = event.data.object as Stripe.Invoice;
        await handleInvoicePaid(invoice);
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        await handleInvoiceFailed(invoice);
        break;
      }

      case "charge.refunded": {
        await markBillingRecordStatus(event.data.object, "refunded");
        break;
      }

      case "charge.dispute.created":
      case "charge.dispute.funds_withdrawn": {
        await markBillingRecordStatus(event.data.object, "disputed");
        break;
      }

      default:
        console.log(`[Webhook] Unhandled event type: ${event.type}`);
    }

    await db
      .update(stripeWebhookEvents)
      .set({
        status: "processed",
        processedAt: new Date(),
        lastError: null,
      })
      .where(eq(stripeWebhookEvents.eventId, event.id));

    return "processed";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db
      .update(stripeWebhookEvents)
      .set({
        status: "failed",
        lastError: message.slice(0, 1000),
      })
      .where(eq(stripeWebhookEvents.eventId, event.id));
    throw error;
  }
}

/**
 * Stripe webhook handler
 * POST /webhooks/stripe
 */
webhooksRouter.post("/stripe", async (c) => {
  if (!stripe) {
    return c.json({ detail: "Stripe not configured" }, 503);
  }
  if (!env.STRIPE_WEBHOOK_SECRET) {
    return c.json({ detail: "Stripe webhook secret not configured" }, 503);
  }

  const signature = c.req.header("stripe-signature");
  if (!signature) {
    return c.json({ detail: "Missing stripe-signature header" }, 400);
  }

  let event: Stripe.Event;
  try {
    const body = await c.req.text();
    event = stripe.webhooks.constructEvent(body, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("Webhook signature verification failed:", err);
    return c.json({ detail: "Invalid signature" }, 400);
  }

  try {
    const outcome = await processStripeWebhookEvent(event);
    if (outcome === "duplicate") {
      return c.json({ received: true, duplicate: true });
    }
    return c.json({ received: true, status: "success" });
  } catch (error) {
    console.error("Webhook handler error:", error);
    return c.json({ detail: "Webhook handler failed" }, 500);
  }
});

export default webhooksRouter;
