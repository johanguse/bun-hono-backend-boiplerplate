import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod/v4";
import { db } from "../../db";
import {
  billingHistory,
  customerSubscriptions,
  organizationMembers,
  organizations,
  subscriptionPlans,
} from "../../db/schema";
import { env } from "../../lib/env";
import { getSubscriptionPeriod } from "../../lib/stripe-webhook";
import { isLiveStatus } from "../../lib/subscription-status";
import { apiRateLimiter, authMiddleware, requireAuth } from "../../middleware";
import {
  cancelSubscription,
  createCheckoutSession,
  createCustomer,
  createPortalSession,
  getSubscription,
  previewSubscriptionPriceChange,
  resumeSubscription,
  retrieveCheckoutSession,
  updateSubscriptionPrice,
} from "../../services/stripe.service";
import { handleCheckoutComplete } from "../webhooks";

const subscriptionsRouter = new Hono();

const checkoutBodySchema = z
  .object({
    organizationId: z.number().int().positive().optional(),
    priceId: z.string().optional(),
    price_id: z.string().optional(),
    plan: z.string().min(1).max(50).optional(),
    cycle: z.enum(["monthly", "yearly"]).optional(),
    interval: z.enum(["monthly", "yearly"]).optional(),
    return_to: z
      .string()
      .regex(/^\/(?!\/)/, "return_to must be a relative path")
      .optional(),
    returnTo: z
      .string()
      .regex(/^\/(?!\/)/, "returnTo must be a relative path")
      .optional(),
    promotion_code: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{2,64}$/, "Invalid promotion code")
      .optional(),
    promotionCode: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{2,64}$/, "Invalid promotion code")
      .optional(),
    success_url: z.string().optional(),
    cancel_url: z.string().optional(),
  })
  .refine((data) => Boolean(data.priceId || data.price_id || data.plan), {
    message: "Either price_id or plan is required",
  });

const verifyCheckoutSchema = z
  .object({
    session_id: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
  })
  .refine((data) => Boolean(data.session_id || data.sessionId), {
    message: "session_id is required",
  });

const planChangeSchema = z.object({
  plan: z.string().min(1).max(50),
  cycle: z.enum(["monthly", "yearly"]).default("monthly"),
});

const paginationSchema = z.object({
  page: z.coerce.number().min(1).default(1),
  size: z.coerce.number().min(1).max(100).default(30),
});

async function checkOrgAccess(
  userId: number,
  orgId: number,
  allowedRoles?: string[],
): Promise<{ allowed: boolean; role?: string }> {
  const [membership] = await db
    .select()
    .from(organizationMembers)
    .where(
      and(eq(organizationMembers.userId, userId), eq(organizationMembers.organizationId, orgId)),
    )
    .limit(1);

  if (!membership) return { allowed: false };
  if (allowedRoles && !allowedRoles.includes(membership.role)) {
    return { allowed: false, role: membership.role };
  }
  return { allowed: true, role: membership.role };
}

function serializePlan(p: typeof subscriptionPlans.$inferSelect) {
  return {
    id: p.id,
    name: p.name,
    display_name: p.displayName,
    description: p.description,
    stripe_price_id_monthly: p.stripePriceIdMonthly,
    stripe_price_id_yearly: p.stripePriceIdYearly,
    stripe_product_id: p.stripeProductId,
    price_monthly_usd: p.priceMonthlyUsd,
    price_yearly_usd: p.priceYearlyUsd,
    price_monthly_eur: p.priceMonthlyEur,
    price_yearly_eur: p.priceYearlyEur,
    price_monthly_gbp: p.priceMonthlyGbp,
    price_yearly_gbp: p.priceYearlyGbp,
    price_monthly_brl: p.priceMonthlyBrl,
    price_yearly_brl: p.priceYearlyBrl,
    max_projects: p.maxProjects,
    max_users: p.maxUsers,
    max_storage_gb: p.maxStorageGb,
    max_ai_credits_monthly: p.maxAiCreditsMonthly,
    features: p.features,
    ai_features_enabled: p.aiFeaturesEnabled,
    is_active: p.isActive,
    sort_order: p.sortOrder,
    created_at: p.createdAt?.toISOString(),
  };
}

/**
 * List subscription plans
 * GET /subscriptions/plans
 */
subscriptionsRouter.get("/plans", async (c) => {
  try {
    const plans = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.isActive, true))
      .orderBy(subscriptionPlans.sortOrder);

    return c.json(plans.map(serializePlan));
  } catch (error) {
    console.error("List plans error:", error);
    return c.json({ detail: "Failed to list plans" }, 500);
  }
});

// Protected routes
subscriptionsRouter.use("*", authMiddleware, requireAuth);

async function resolvePriceAndPlan(params: {
  priceId?: string;
  plan?: string;
  cycle: "monthly" | "yearly";
}) {
  if (params.plan) {
    const [planRow] = await db
      .select()
      .from(subscriptionPlans)
      .where(eq(subscriptionPlans.name, params.plan))
      .limit(1);

    const resolvedPriceId =
      params.cycle === "yearly" ? planRow?.stripePriceIdYearly : planRow?.stripePriceIdMonthly;

    return {
      priceId: resolvedPriceId ?? null,
      planRow: planRow ?? null,
    };
  }

  if (!params.priceId) return { priceId: null, planRow: null };

  const [planRow] = await db
    .select()
    .from(subscriptionPlans)
    .where(
      params.cycle === "yearly"
        ? eq(subscriptionPlans.stripePriceIdYearly, params.priceId)
        : eq(subscriptionPlans.stripePriceIdMonthly, params.priceId),
    )
    .limit(1);

  return { priceId: params.priceId, planRow: planRow ?? null };
}

async function handleCreateCheckout(
  c: Context,
  organizationId: number,
  body: z.infer<typeof checkoutBodySchema>,
) {
  const user = c.get("user");
  const access = await checkOrgAccess(user!.id, organizationId, ["owner", "admin"]);
  if (!access.allowed) {
    return c.json({ detail: "Only organization admins can manage subscriptions" }, 403);
  }

  let [subscription] = await db
    .select()
    .from(customerSubscriptions)
    .where(eq(customerSubscriptions.organizationId, organizationId))
    .limit(1);

  if (subscription && isLiveStatus(subscription.status)) {
    return c.json(
      {
        detail:
          "This organization already has an active subscription. Use the plan change action to change plans.",
      },
      409,
    );
  }

  const cycle = body.cycle ?? body.interval ?? "monthly";
  const { priceId, planRow } = await resolvePriceAndPlan({
    priceId: body.price_id ?? body.priceId,
    plan: body.plan,
    cycle,
  });
  if (!priceId) {
    return c.json({ detail: "Subscription price is not configured" }, 503);
  }

  const [org] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);

  let customerId = subscription?.stripeCustomerId ?? org?.stripeCustomerId ?? null;
  if (!customerId) {
    const customer = await createCustomer({
      email: user!.email,
      name: org?.name,
      metadata: { organization_id: String(organizationId) },
    });
    if (!customer) {
      return c.json({ detail: "Stripe not configured" }, 503);
    }
    customerId = customer.id;

    await db
      .update(organizations)
      .set({ stripeCustomerId: customerId, updatedAt: new Date() })
      .where(eq(organizations.id, organizationId));

    if (!subscription) {
      [subscription] = await db
        .insert(customerSubscriptions)
        .values({
          organizationId,
          stripeCustomerId: customerId,
          status: "incomplete",
        })
        .returning();
    } else {
      await db
        .update(customerSubscriptions)
        .set({ stripeCustomerId: customerId })
        .where(eq(customerSubscriptions.id, subscription.id));
    }
  }

  const returnPath = body.return_to ?? body.returnTo ?? "/settings/billing";
  const baseFrontend = env.FRONTEND_URL.replace(/\/$/, "");
  const successUrl =
    body.success_url && body.success_url.includes("{CHECKOUT_SESSION_ID}")
      ? body.success_url
      : `${baseFrontend}${returnPath}?success=true&session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = body.cancel_url ?? `${baseFrontend}${returnPath}?canceled=true`;

  const session = await createCheckoutSession({
    customerId,
    priceId,
    successUrl,
    cancelUrl,
    promotionCode: body.promotion_code ?? body.promotionCode,
    metadata: {
      organization_id: String(organizationId),
      plan_id: planRow ? String(planRow.id) : "",
      plan_name: planRow?.name ?? body.plan ?? "",
      billing_cycle: cycle,
    },
  });

  if (!session) {
    return c.json({ detail: "Failed to create checkout session" }, 503);
  }

  return c.json({ session_id: session.id, checkout_url: session.url });
}

async function handleGetSubscription(c: Context, organizationId: number) {
  const user = c.get("user");
  const access = await checkOrgAccess(user!.id, organizationId);
  if (!access.allowed) {
    return c.json({ detail: "Access denied" }, 403);
  }

  const [row] = await db
    .select({
      subscription: customerSubscriptions,
      plan: subscriptionPlans,
    })
    .from(customerSubscriptions)
    .leftJoin(subscriptionPlans, eq(customerSubscriptions.planId, subscriptionPlans.id))
    .where(eq(customerSubscriptions.organizationId, organizationId))
    .limit(1);

  if (!row) {
    return c.json({ detail: "No subscription found" }, 404);
  }

  const sub = row.subscription;
  const stripeManaged = Boolean(sub.stripeCustomerId && sub.stripeSubscriptionId);
  return c.json({
    id: sub.id,
    organization_id: sub.organizationId,
    plan_id: sub.planId,
    stripe_customer_id: sub.stripeCustomerId,
    stripe_subscription_id: sub.stripeSubscriptionId,
    stripe_managed: stripeManaged,
    status: sub.status,
    current_period_start: sub.currentPeriodStart?.toISOString() ?? null,
    current_period_end: sub.currentPeriodEnd?.toISOString() ?? null,
    cancel_at_period_end: sub.cancelAtPeriodEnd,
    canceled_at: sub.canceledAt?.toISOString() ?? null,
    trial_start: sub.trialStart?.toISOString() ?? null,
    trial_end: sub.trialEnd?.toISOString() ?? null,
    scheduled_plan_name: sub.scheduledPlanName ?? null,
    scheduled_billing_cycle: sub.scheduledBillingCycle ?? null,
    scheduled_change_at: sub.scheduledChangeAt?.toISOString() ?? null,
    current_users_count: sub.currentUsersCount,
    current_projects_count: sub.currentProjectsCount,
    current_storage_gb: sub.currentStorageGb,
    created_at: sub.createdAt?.toISOString(),
    updated_at: sub.updatedAt?.toISOString() ?? sub.createdAt?.toISOString(),
    plan: row.plan ? serializePlan(row.plan) : null,
  });
}

async function handleGetUsage(c: Context, organizationId: number) {
  const user = c.get("user");
  const access = await checkOrgAccess(user!.id, organizationId);
  if (!access.allowed) {
    return c.json({ detail: "Access denied" }, 403);
  }

  const [row] = await db
    .select({
      subscription: customerSubscriptions,
      plan: subscriptionPlans,
    })
    .from(customerSubscriptions)
    .leftJoin(subscriptionPlans, eq(customerSubscriptions.planId, subscriptionPlans.id))
    .where(eq(customerSubscriptions.organizationId, organizationId))
    .limit(1);

  if (!row?.plan) {
    return c.json({ detail: "No active subscription found" }, 404);
  }

  const { subscription, plan } = row;
  const pct = (used: number, max: number) => (max > 0 ? (used / max) * 100 : 0);

  return c.json({
    organization_id: organizationId,
    plan_name: plan.name,
    plan_display_name: plan.displayName,
    status: subscription.status,
    trial_start: subscription.trialStart?.toISOString() ?? null,
    trial_end: subscription.trialEnd?.toISOString() ?? null,
    max_projects: plan.maxProjects,
    max_users: plan.maxUsers,
    max_storage_gb: plan.maxStorageGb,
    current_projects: subscription.currentProjectsCount,
    current_users: subscription.currentUsersCount,
    current_storage_gb: subscription.currentStorageGb,
    projects_usage_percent: pct(subscription.currentProjectsCount, plan.maxProjects),
    users_usage_percent: pct(subscription.currentUsersCount, plan.maxUsers),
    storage_usage_percent: pct(subscription.currentStorageGb, plan.maxStorageGb),
  });
}

async function handlePortal(c: Context, organizationId: number) {
  const user = c.get("user");
  const access = await checkOrgAccess(user!.id, organizationId, ["owner", "admin"]);
  if (!access.allowed) {
    return c.json({ detail: "Only organization admins can access billing portal" }, 403);
  }

  const [subscription] = await db
    .select()
    .from(customerSubscriptions)
    .where(eq(customerSubscriptions.organizationId, organizationId))
    .limit(1);

  if (!subscription?.stripeCustomerId) {
    return c.json({ detail: "No subscription found" }, 404);
  }

  const returnUrl = c.req.query("return_url") || `${env.FRONTEND_URL}/settings/billing`;
  const session = await createPortalSession({
    customerId: subscription.stripeCustomerId,
    returnUrl,
  });

  if (!session) {
    return c.json({ detail: "Failed to create portal session" }, 503);
  }

  return c.json({ portal_url: session.url });
}

async function handleCancel(c: Context, organizationId: number) {
  const user = c.get("user");
  const access = await checkOrgAccess(user!.id, organizationId, ["owner", "admin"]);
  if (!access.allowed) {
    return c.json({ detail: "Only organization admins can cancel subscriptions" }, 403);
  }

  const [subscription] = await db
    .select()
    .from(customerSubscriptions)
    .where(eq(customerSubscriptions.organizationId, organizationId))
    .limit(1);

  if (!subscription?.stripeSubscriptionId) {
    return c.json({ detail: "No active subscription" }, 404);
  }

  await cancelSubscription(subscription.stripeSubscriptionId, false);
  await db
    .update(customerSubscriptions)
    .set({
      cancelAtPeriodEnd: true,
      canceledAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(customerSubscriptions.id, subscription.id));

  return c.json({ success: true });
}

async function handleVerifyCheckout(
  c: Context,
  organizationId: number,
  body: z.infer<typeof verifyCheckoutSchema>,
) {
  const user = c.get("user");
  const access = await checkOrgAccess(user!.id, organizationId, ["owner", "admin"]);
  if (!access.allowed) {
    return c.json({ detail: "Only organization admins can verify checkout sessions" }, 403);
  }

  const sessionId = (body.session_id ?? body.sessionId)!;
  const session = await retrieveCheckoutSession(sessionId);
  if (!session) {
    return c.json({ detail: "Stripe not configured" }, 503);
  }
  if (session.mode !== "subscription" || session.status !== "complete") {
    return c.json({ detail: "Checkout session is not complete" }, 409);
  }

  const metaOrgId = session.metadata?.organization_id ?? session.metadata?.organizationId;
  if (!metaOrgId || Number.parseInt(metaOrgId, 10) !== organizationId) {
    return c.json({ detail: "Checkout session does not belong to this organization" }, 403);
  }
  if (!session.subscription) {
    return c.json({ detail: "Checkout session has no subscription" }, 409);
  }

  const planName = await handleCheckoutComplete(session);
  return c.json({ success: true, plan: planName, session_id: session.id });
}

async function computePlanChangePreview(
  organizationId: number,
  targetPlanName: string,
  cycle: "monthly" | "yearly",
) {
  const [row] = await db
    .select({
      subscription: customerSubscriptions,
      plan: subscriptionPlans,
    })
    .from(customerSubscriptions)
    .leftJoin(subscriptionPlans, eq(customerSubscriptions.planId, subscriptionPlans.id))
    .where(eq(customerSubscriptions.organizationId, organizationId))
    .limit(1);

  const subscription = row?.subscription;
  if (
    !subscription?.stripeSubscriptionId ||
    !subscription.stripeCustomerId ||
    !isLiveStatus(subscription.status)
  ) {
    return { error: "No active Stripe subscription found to change", status: 409 as const };
  }

  const { priceId: targetPriceId, planRow: targetPlan } = await resolvePriceAndPlan({
    plan: targetPlanName,
    cycle,
  });
  if (!targetPriceId) {
    return { error: "Target plan price is not configured", status: 503 as const };
  }

  const stripeSub = await getSubscription(subscription.stripeSubscriptionId);
  if (!stripeSub) {
    return { error: "Stripe not configured", status: 503 as const };
  }

  const currentItem = stripeSub.items.data[0];
  if (!currentItem) {
    return { error: "Subscription has no billable items", status: 409 as const };
  }

  if (currentItem.price.id === targetPriceId) {
    return {
      subscription,
      targetPlan,
      targetPriceId,
      currentItemId: currentItem.id,
      change: "same" as const,
      charge_today_cents: 0,
      effective_at: new Date(),
    };
  }

  const period = getSubscriptionPeriod(stripeSub);
  const currentAmount = currentItem.price.unit_amount ?? 0;
  const currentInterval = currentItem.price.recurring?.interval ?? "month";
  const targetAmount =
    cycle === "yearly" ? (targetPlan?.priceYearlyUsd ?? 0) : (targetPlan?.priceMonthlyUsd ?? 0);
  const targetInterval = cycle === "yearly" ? "year" : "month";
  const isIntervalUp =
    currentInterval === "month" && targetInterval === "year" && row?.plan?.name === targetPlanName;
  const isUpgrade = targetAmount > currentAmount || isIntervalUp;

  if (!isUpgrade) {
    return {
      subscription,
      targetPlan,
      targetPriceId,
      currentItemId: currentItem.id,
      change: "downgrade" as const,
      charge_today_cents: 0,
      effective_at: period.end ?? subscription.currentPeriodEnd ?? new Date(),
    };
  }

  const previewAmount = await previewSubscriptionPriceChange({
    customerId: subscription.stripeCustomerId,
    subscriptionId: subscription.stripeSubscriptionId,
    subscriptionItemId: currentItem.id,
    targetPriceId,
  });

  return {
    subscription,
    targetPlan,
    targetPriceId,
    currentItemId: currentItem.id,
    change: isIntervalUp ? ("interval_up" as const) : ("upgrade" as const),
    charge_today_cents: previewAmount ?? Math.max(0, targetAmount - currentAmount),
    effective_at: new Date(),
  };
}

async function handleBillingHistory(
  c: Context,
  organizationId: number,
  page: number,
  size: number,
) {
  const user = c.get("user");
  const access = await checkOrgAccess(user!.id, organizationId, ["owner", "admin"]);
  if (!access.allowed) {
    return c.json({ detail: "Only organization admins can view billing history" }, 403);
  }

  const [subscription] = await db
    .select()
    .from(customerSubscriptions)
    .where(eq(customerSubscriptions.organizationId, organizationId))
    .limit(1);

  if (!subscription) {
    return c.json({ items: [], total: 0, page, size, pages: 0 });
  }

  const offset = (page - 1) * size;
  const history = await db
    .select()
    .from(billingHistory)
    .where(eq(billingHistory.subscriptionId, subscription.id))
    .orderBy(desc(billingHistory.invoiceDate))
    .limit(size)
    .offset(offset);

  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(billingHistory)
    .where(eq(billingHistory.subscriptionId, subscription.id));
  const count = Number(countResult[0]?.count ?? 0);

  return c.json({
    items: history.map((h) => ({
      id: h.id,
      subscription_id: h.subscriptionId,
      stripe_invoice_id: h.stripeInvoiceId,
      stripe_payment_intent_id: h.stripePaymentIntentId,
      amount: h.amount,
      currency: h.currency,
      status: h.status,
      invoice_date: h.invoiceDate?.toISOString(),
      paid_at: h.paidAt?.toISOString() ?? null,
      invoice_url: h.invoiceUrl,
      invoice_pdf: h.invoicePdf,
      description: h.description,
    })),
    total: count,
    page,
    size,
    pages: Math.ceil(count / size),
  });
}

// ── FastAPI-parity routes (`/organizations/:organizationId/...`) ─────────────

subscriptionsRouter.post(
  "/organizations/:organizationId/checkout",
  apiRateLimiter,
  zValidator("json", checkoutBodySchema),
  async (c) => {
    const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
    return handleCreateCheckout(c, organizationId, c.req.valid("json"));
  },
);

subscriptionsRouter.post(
  "/organizations/:organizationId/verify-checkout",
  apiRateLimiter,
  zValidator("json", verifyCheckoutSchema),
  async (c) => {
    const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
    return handleVerifyCheckout(c, organizationId, c.req.valid("json"));
  },
);

subscriptionsRouter.post(
  "/organizations/:organizationId/change-plan/preview",
  apiRateLimiter,
  zValidator("json", planChangeSchema),
  async (c) => {
    const user = c.get("user");
    const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
    const access = await checkOrgAccess(user!.id, organizationId, ["owner", "admin"]);
    if (!access.allowed) {
      return c.json({ detail: "Only organization admins can change plans" }, 403);
    }

    const { plan, cycle } = c.req.valid("json");
    const result = await computePlanChangePreview(organizationId, plan, cycle);
    if ("error" in result) {
      return c.json({ detail: result.error }, result.status);
    }
    return c.json({
      change: result.change,
      charge_today_cents: result.charge_today_cents,
      effective_at: result.effective_at.toISOString(),
    });
  },
);

subscriptionsRouter.post(
  "/organizations/:organizationId/change-plan",
  apiRateLimiter,
  zValidator("json", planChangeSchema),
  async (c) => {
    const user = c.get("user");
    const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
    const access = await checkOrgAccess(user!.id, organizationId, ["owner", "admin"]);
    if (!access.allowed) {
      return c.json({ detail: "Only organization admins can change plans" }, 403);
    }

    const { plan, cycle } = c.req.valid("json");
    const preview = await computePlanChangePreview(organizationId, plan, cycle);
    if ("error" in preview) {
      return c.json({ detail: preview.error }, preview.status);
    }

    const { subscription, targetPlan, targetPriceId, currentItemId } = preview;

    if (preview.change === "same") {
      if (subscription.cancelAtPeriodEnd && subscription.stripeSubscriptionId) {
        await resumeSubscription(subscription.stripeSubscriptionId);
      }
      await db
        .update(customerSubscriptions)
        .set({
          cancelAtPeriodEnd: false,
          scheduledPlanName: null,
          scheduledBillingCycle: null,
          scheduledChangeAt: null,
          updatedAt: new Date(),
        })
        .where(eq(customerSubscriptions.id, subscription.id));

      return c.json({
        success: true,
        result: "same",
        plan,
        cycle,
        cancel_at_period_end: false,
        scheduled_change_at: null,
      });
    }

    if (preview.change === "downgrade") {
      await db
        .update(customerSubscriptions)
        .set({
          scheduledPlanName: plan,
          scheduledBillingCycle: cycle,
          scheduledChangeAt: preview.effective_at,
          updatedAt: new Date(),
        })
        .where(eq(customerSubscriptions.id, subscription.id));

      return c.json({
        success: true,
        result: "scheduled",
        plan,
        cycle,
        cancel_at_period_end: false,
        scheduled_change_at: preview.effective_at.toISOString(),
      });
    }

    const updated = await updateSubscriptionPrice({
      subscriptionId: subscription.stripeSubscriptionId!,
      subscriptionItemId: currentItemId,
      targetPriceId,
    });
    if (!updated) {
      return c.json({ detail: "Failed to update subscription" }, 503);
    }

    const period = getSubscriptionPeriod(updated);
    await db
      .update(customerSubscriptions)
      .set({
        status: updated.status,
        ...(targetPlan ? { planId: targetPlan.id } : {}),
        ...(period.start ? { currentPeriodStart: period.start } : {}),
        ...(period.end ? { currentPeriodEnd: period.end } : {}),
        cancelAtPeriodEnd: false,
        scheduledPlanName: null,
        scheduledBillingCycle: null,
        scheduledChangeAt: null,
        updatedAt: new Date(),
      })
      .where(eq(customerSubscriptions.id, subscription.id));

    return c.json({
      success: true,
      result: "changed",
      plan,
      cycle,
      cancel_at_period_end: false,
      scheduled_change_at: null,
    });
  },
);

subscriptionsRouter.get("/organizations/:organizationId/subscription", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handleGetSubscription(c, organizationId);
});

subscriptionsRouter.get("/organizations/:organizationId/usage", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handleGetUsage(c, organizationId);
});

subscriptionsRouter.post("/organizations/:organizationId/portal", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handlePortal(c, organizationId);
});

subscriptionsRouter.post("/organizations/:organizationId/cancel", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handleCancel(c, organizationId);
});

subscriptionsRouter.get(
  "/organizations/:organizationId/billing-history",
  zValidator("query", paginationSchema),
  async (c) => {
    const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
    const { page, size } = c.req.valid("query");
    return handleBillingHistory(c, organizationId, page, size);
  },
);

// ── Backwards-compatible legacy Bun/Hono route aliases ───────────────────────

subscriptionsRouter.post(
  "/checkout",
  apiRateLimiter,
  zValidator("json", checkoutBodySchema),
  async (c) => {
    const body = c.req.valid("json");
    if (!body.organizationId) {
      return c.json({ detail: "organizationId is required" }, 400);
    }
    return handleCreateCheckout(c, body.organizationId, body);
  },
);

subscriptionsRouter.get("/:organizationId", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handleGetSubscription(c, organizationId);
});

subscriptionsRouter.get("/:organizationId/usage", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handleGetUsage(c, organizationId);
});

subscriptionsRouter.post("/:organizationId/portal", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handlePortal(c, organizationId);
});

subscriptionsRouter.post("/:organizationId/cancel", async (c) => {
  const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
  return handleCancel(c, organizationId);
});

subscriptionsRouter.get(
  "/:organizationId/billing-history",
  zValidator("query", paginationSchema),
  async (c) => {
    const organizationId = Number.parseInt(c.req.param("organizationId"), 10);
    const { page, size } = c.req.valid("query");
    return handleBillingHistory(c, organizationId, page, size);
  },
);

export default subscriptionsRouter;
