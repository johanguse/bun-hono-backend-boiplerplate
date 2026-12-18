/**
 * Centralized Stripe subscription entitlement & live-status definitions.
 */

export const ENTITLED_SUBSCRIPTION_STATUSES: readonly string[] = ["active", "trialing"] as const;

export const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = [
  "active",
  "trialing",
  "past_due",
] as const;

export function isEntitledStatus(status: string | null | undefined): boolean {
  return Boolean(status && ENTITLED_SUBSCRIPTION_STATUSES.includes(status));
}

export function isLiveStatus(status: string | null | undefined): boolean {
  return Boolean(status && LIVE_SUBSCRIPTION_STATUSES.includes(status));
}
