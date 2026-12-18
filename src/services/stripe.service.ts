import Stripe from "stripe";
import { env } from "../lib/env";

// Initialize Stripe client (Stripe SDK v22 defaults to current Clover API)
export const stripe = env.STRIPE_SECRET_KEY ? new Stripe(env.STRIPE_SECRET_KEY) : null;

export function isDiscountRejectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    type?: string;
    param?: string;
    code?: string;
    message?: string;
  };
  if (err.type !== "StripeInvalidRequestError") return false;
  if (err.param?.startsWith("discounts")) return true;
  if (err.code === "coupon_expired" || err.code === "promotion_code_expired") return true;
  return /\b(discount|coupon|promotion code)\b/i.test(err.message ?? "");
}

export async function resolveCheckoutDiscount(
  promotionCode: string,
): Promise<{ promotion_code: string } | { coupon: string } | null> {
  if (!stripe) return null;

  try {
    const promos = await stripe.promotionCodes.list({
      code: promotionCode,
      active: true,
      limit: 1,
    });
    const promo = promos.data[0];
    if (promo) {
      return { promotion_code: promo.id };
    }
  } catch (error) {
    console.warn(`[Stripe] promotion_code lookup failed for "${promotionCode}":`, error);
  }

  try {
    const coupon = await stripe.coupons.retrieve(promotionCode);
    if (coupon.valid) {
      return { coupon: coupon.id };
    }
  } catch {
    // Not a valid coupon ID
  }

  return null;
}

/**
 * Create a Stripe customer
 */
export async function createCustomer(params: {
  email: string;
  name?: string;
  metadata?: Record<string, string>;
}): Promise<Stripe.Customer | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }

  return stripe.customers.create({
    email: params.email,
    name: params.name,
    metadata: params.metadata,
  });
}

/**
 * Create a checkout session for subscription with optional promo code fallback
 */
export async function createCheckoutSession(params: {
  customerId: string;
  priceId: string;
  successUrl: string;
  cancelUrl: string;
  promotionCode?: string;
  metadata?: Record<string, string>;
}): Promise<Stripe.Checkout.Session | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }

  const baseParams: Stripe.Checkout.SessionCreateParams = {
    customer: params.customerId,
    mode: "subscription",
    payment_method_types: ["card"],
    line_items: [
      {
        price: params.priceId,
        quantity: 1,
      },
    ],
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    subscription_data: params.metadata ? { metadata: params.metadata } : undefined,
    metadata: params.metadata,
  };

  const discount = params.promotionCode
    ? await resolveCheckoutDiscount(params.promotionCode)
    : null;

  if (discount) {
    try {
      return await stripe.checkout.sessions.create({
        ...baseParams,
        discounts: [discount],
      });
    } catch (discountError) {
      if (!isDiscountRejectionError(discountError)) throw discountError;
      console.warn(
        `[Checkout] Pre-applied promo '${params.promotionCode}' rejected by Stripe; continuing without it`,
      );
      return stripe.checkout.sessions.create({
        ...baseParams,
        allow_promotion_codes: true,
      });
    }
  }

  return stripe.checkout.sessions.create({
    ...baseParams,
    allow_promotion_codes: true,
  });
}

/**
 * Retrieve a checkout session
 */
export async function retrieveCheckoutSession(
  sessionId: string,
): Promise<Stripe.Checkout.Session | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }
  return stripe.checkout.sessions.retrieve(sessionId);
}

/**
 * Create a billing portal session
 */
export async function createPortalSession(params: {
  customerId: string;
  returnUrl: string;
}): Promise<Stripe.BillingPortal.Session | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }

  return stripe.billingPortal.sessions.create({
    customer: params.customerId,
    return_url: params.returnUrl,
  });
}

/**
 * Get subscription details
 */
export async function getSubscription(subscriptionId: string): Promise<Stripe.Subscription | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }

  return stripe.subscriptions.retrieve(subscriptionId);
}

/**
 * Preview upcoming invoice for a subscription price change
 */
export async function previewSubscriptionPriceChange(params: {
  customerId: string;
  subscriptionId: string;
  subscriptionItemId: string;
  targetPriceId: string;
}): Promise<number | null> {
  if (!stripe) return null;
  try {
    const preview = await stripe.invoices.createPreview({
      customer: params.customerId,
      subscription: params.subscriptionId,
      subscription_details: {
        items: [{ id: params.subscriptionItemId, price: params.targetPriceId }],
        proration_behavior: "create_prorations",
      },
    });
    return Math.max(0, preview.amount_due ?? 0);
  } catch {
    return null;
  }
}

/**
 * Update subscription price in-place with proration
 */
export async function updateSubscriptionPrice(params: {
  subscriptionId: string;
  subscriptionItemId: string;
  targetPriceId: string;
}): Promise<Stripe.Subscription | null> {
  if (!stripe) return null;
  return stripe.subscriptions.update(params.subscriptionId, {
    items: [{ id: params.subscriptionItemId, price: params.targetPriceId }],
    proration_behavior: "create_prorations",
    cancel_at_period_end: false,
  });
}

/**
 * Cancel subscription
 */
export async function cancelSubscription(
  subscriptionId: string,
  immediately = false,
): Promise<Stripe.Subscription | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }

  if (immediately) {
    return stripe.subscriptions.cancel(subscriptionId);
  }

  return stripe.subscriptions.update(subscriptionId, {
    cancel_at_period_end: true,
  });
}

/**
 * Clear a scheduled cancellation on a Stripe subscription
 */
export async function resumeSubscription(
  subscriptionId: string,
): Promise<Stripe.Subscription | null> {
  if (!stripe) return null;
  return stripe.subscriptions.update(subscriptionId, {
    cancel_at_period_end: false,
  });
}

/**
 * Verify Stripe webhook signature
 */
export function constructWebhookEvent(payload: string, signature: string): Stripe.Event | null {
  if (!stripe || !env.STRIPE_WEBHOOK_SECRET) {
    console.warn("[DEV] Stripe webhook not configured");
    return null;
  }

  try {
    return stripe.webhooks.constructEvent(payload, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch (error) {
    console.error("Webhook signature verification failed:", error);
    return null;
  }
}

/**
 * Get customer by ID
 */
export async function getCustomer(customerId: string): Promise<Stripe.Customer | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }

  const customer = await stripe.customers.retrieve(customerId);
  if (customer.deleted) {
    return null;
  }
  return customer as Stripe.Customer;
}

/**
 * List invoices for a customer
 */
export async function listInvoices(customerId: string, limit = 10): Promise<Stripe.Invoice[]> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return [];
  }

  const invoices = await stripe.invoices.list({
    customer: customerId,
    limit,
  });

  return invoices.data;
}

/**
 * Update Stripe customer with billing information
 */
export async function updateCustomerBillingInfo(params: {
  customerId: string;
  name?: string;
  email?: string;
  taxId?: string;
  address?: {
    line1?: string;
    city?: string;
    state?: string;
    postal_code?: string;
    country?: string;
  };
  metadata?: Record<string, string>;
}): Promise<Stripe.Customer | null> {
  if (!stripe) {
    console.warn("[DEV] Stripe not configured");
    return null;
  }

  const updateData: Stripe.CustomerUpdateParams = {};

  if (params.name) {
    updateData.name = params.name;
  }

  if (params.email) {
    updateData.email = params.email;
  }

  if (params.address) {
    updateData.address = {
      line1: params.address.line1 || "",
      city: params.address.city || "",
      state: params.address.state || "",
      postal_code: params.address.postal_code || "",
      country: params.address.country || "",
    };
  }

  updateData.metadata = {
    ...params.metadata,
    tax_id: params.taxId || "",
    updated_at: new Date().toISOString(),
  };

  return stripe.customers.update(params.customerId, updateData);
}
