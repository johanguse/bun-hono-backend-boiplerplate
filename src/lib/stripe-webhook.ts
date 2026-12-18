/**
 * Stripe API version-agnostic payload helpers (supports pre- and post-Basil/Clover).
 */

export function stripeObjectId(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

/**
 * Resolve the subscription ID associated with an invoice across Stripe versions.
 * Basil (`2025-03-31`) and later moved `invoice.subscription` to
 * `invoice.parent.subscription_details.subscription`.
 */
export function getInvoiceSubscriptionId(invoice: unknown): string | null {
  if (!invoice || typeof invoice !== "object") return null;

  const value = invoice as {
    subscription?: unknown;
    parent?: {
      type?: unknown;
      subscription_details?: { subscription?: unknown };
    } | null;
  };

  const legacy = stripeObjectId(value.subscription);
  if (legacy) return legacy;

  if (value.parent?.type !== "subscription_details") return null;
  return stripeObjectId(value.parent.subscription_details?.subscription);
}

/**
 * Resolve a subscription's current billing period across Stripe versions.
 * Basil/Clover moved `current_period_start` / `current_period_end` onto items.
 */
export function getSubscriptionPeriod(subscription: unknown): {
  start: Date | null;
  end: Date | null;
} {
  if (!subscription || typeof subscription !== "object") {
    return { start: null, end: null };
  }

  const value = subscription as {
    current_period_start?: unknown;
    current_period_end?: unknown;
    items?: { data?: unknown };
  };

  const starts: number[] = [];
  const ends: number[] = [];

  const items = Array.isArray(value.items?.data) ? value.items.data : [];
  for (const item of items) {
    const period = item as {
      current_period_start?: unknown;
      current_period_end?: unknown;
    };
    if (typeof period.current_period_start === "number") {
      starts.push(period.current_period_start);
    }
    if (typeof period.current_period_end === "number") {
      ends.push(period.current_period_end);
    }
  }

  if (typeof value.current_period_start === "number") {
    starts.push(value.current_period_start);
  }
  if (typeof value.current_period_end === "number") {
    ends.push(value.current_period_end);
  }

  return {
    start: starts.length ? new Date(Math.min(...starts) * 1000) : null,
    end: ends.length ? new Date(Math.max(...ends) * 1000) : null,
  };
}

interface InvoiceLineLike {
  amount?: number;
  proration?: boolean;
  period?: { start?: number; end?: number };
  price?: { id?: string } | string | null;
  pricing?: { price_details?: { price?: string | { id?: string } } } | null;
  parent?: {
    subscription_item_details?: { proration?: boolean } | null;
    invoice_item_details?: { proration?: boolean } | null;
  } | null;
}

function invoiceLines(invoice: unknown): InvoiceLineLike[] {
  const data = (invoice as { lines?: { data?: unknown } } | null)?.lines?.data;
  return Array.isArray(data) ? (data as InvoiceLineLike[]) : [];
}

function lineIsProration(line: InvoiceLineLike): boolean {
  return (
    line.proration === true ||
    line.parent?.subscription_item_details?.proration === true ||
    line.parent?.invoice_item_details?.proration === true
  );
}

function invoiceLinePriceId(line: InvoiceLineLike): string | null {
  const modern = line.pricing?.price_details?.price;
  return stripeObjectId(modern) ?? stripeObjectId(line.price);
}

export interface InvoicePeriod {
  start: Date;
  end: Date;
  grantsPeriod: boolean;
}

const PERIOD_REASONS = new Set(["subscription_create", "subscription_cycle"]);

export function getInvoicePeriod(invoice: unknown): InvoicePeriod | null {
  const reason = (invoice as { billing_reason?: unknown })?.billing_reason;
  const full = invoiceLines(invoice).find(
    (line) =>
      !lineIsProration(line) &&
      typeof line.period?.start === "number" &&
      typeof line.period?.end === "number" &&
      line.period.end > line.period.start,
  );
  if (!full?.period?.start || !full.period.end) return null;
  const grantsPeriod =
    (typeof reason === "string" && PERIOD_REASONS.has(reason)) || reason === "subscription_update";
  return {
    start: new Date(full.period.start * 1000),
    end: new Date(full.period.end * 1000),
    grantsPeriod,
  };
}

export function getProrationPrices(
  invoice: unknown,
): { fromPriceId: string; toPriceId: string } | null {
  const lines = invoiceLines(invoice).filter(lineIsProration);
  const from = lines.find((line) => (line.amount ?? 0) < 0);
  const to = lines.find((line) => (line.amount ?? 0) > 0);
  const fromPriceId = from ? invoiceLinePriceId(from) : null;
  const toPriceId = to ? invoiceLinePriceId(to) : null;
  return fromPriceId && toPriceId ? { fromPriceId, toPriceId } : null;
}

export function getInvoicePaidAt(invoice: unknown): Date {
  const value = invoice as {
    status_transitions?: { paid_at?: number | null };
    created?: number;
  };
  const seconds = value?.status_transitions?.paid_at ?? value?.created;
  return typeof seconds === "number" ? new Date(seconds * 1000) : new Date();
}

export function getPaymentIntentId(value: unknown): string | null {
  return stripeObjectId((value as { payment_intent?: unknown } | null)?.payment_intent);
}

export function getLegacyChargeInvoiceId(charge: unknown): string | null {
  return stripeObjectId((charge as { invoice?: unknown } | null)?.invoice);
}
