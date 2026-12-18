import { describe, expect, it } from "vitest";
import {
  getInvoicePaidAt,
  getInvoicePeriod,
  getInvoiceSubscriptionId,
  getLegacyChargeInvoiceId,
  getPaymentIntentId,
  getProrationPrices,
  getSubscriptionPeriod,
} from "../stripe-webhook";
import { isEntitledStatus, isLiveStatus } from "../subscription-status";

describe("stripe-webhook helpers (Basil/Clover compatibility)", () => {
  it("resolves subscription period from Clover item fields", () => {
    const period = getSubscriptionPeriod({
      items: {
        data: [
          { current_period_start: 1700000000, current_period_end: 1702592000 },
          { current_period_start: 1699900000, current_period_end: 1703000000 },
        ],
      },
    });
    expect(period.start?.getTime()).toBe(1699900000 * 1000);
    expect(period.end?.getTime()).toBe(1703000000 * 1000);
  });

  it("falls back to legacy top-level subscription period fields", () => {
    const period = getSubscriptionPeriod({
      current_period_start: 1700000000,
      current_period_end: 1702592000,
    });
    expect(period.start?.getTime()).toBe(1700000000 * 1000);
    expect(period.end?.getTime()).toBe(1702592000 * 1000);
  });

  it("resolves invoice subscription ID from Basil parent or legacy field", () => {
    expect(
      getInvoiceSubscriptionId({
        parent: {
          type: "subscription_details",
          subscription_details: { subscription: "sub_basil_1" },
        },
      }),
    ).toBe("sub_basil_1");
    expect(getInvoiceSubscriptionId({ subscription: "sub_legacy_2" })).toBe("sub_legacy_2");
    expect(getInvoiceSubscriptionId({ subscription: { id: "sub_exp_3" } })).toBe("sub_exp_3");
  });

  it("extracts non-proration invoice period and proration price pair", () => {
    const invoice = {
      billing_reason: "subscription_cycle",
      lines: {
        data: [
          {
            proration: true,
            amount: -500,
            pricing: { price_details: { price: "price_old" } },
            period: { start: 1700000000, end: 1701000000 },
          },
          {
            parent: { subscription_item_details: { proration: true } },
            amount: 1500,
            pricing: { price_details: { price: "price_new" } },
            period: { start: 1700000000, end: 1701000000 },
          },
          {
            proration: false,
            amount: 2900,
            period: { start: 1702000000, end: 1704592000 },
          },
        ],
      },
      status_transitions: { paid_at: 1702000050 },
    };

    const period = getInvoicePeriod(invoice);
    expect(period?.grantsPeriod).toBe(true);
    expect(period?.start.getTime()).toBe(1702000000 * 1000);
    expect(period?.end.getTime()).toBe(1704592000 * 1000);
    expect(getProrationPrices(invoice)).toEqual({
      fromPriceId: "price_old",
      toPriceId: "price_new",
    });
    expect(getInvoicePaidAt(invoice).getTime()).toBe(1702000050 * 1000);
  });

  it("extracts payment intent and legacy invoice ID from charges", () => {
    expect(getPaymentIntentId({ payment_intent: { id: "pi_123" } })).toBe("pi_123");
    expect(getLegacyChargeInvoiceId({ invoice: "in_456" })).toBe("in_456");
  });
});

describe("subscription-status helpers", () => {
  it("classifies entitled vs live statuses", () => {
    expect(isEntitledStatus("active")).toBe(true);
    expect(isEntitledStatus("trialing")).toBe(true);
    expect(isEntitledStatus("past_due")).toBe(false);
    expect(isEntitledStatus("canceled")).toBe(false);

    expect(isLiveStatus("active")).toBe(true);
    expect(isLiveStatus("trialing")).toBe(true);
    expect(isLiveStatus("past_due")).toBe(true);
    expect(isLiveStatus("canceled")).toBe(false);
    expect(isLiveStatus(null)).toBe(false);
  });
});
