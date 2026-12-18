import type { MiddlewareHandler } from "hono";
import { env } from "../lib/env";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const UNAVAILABLE_CODES = new Set([
  "invalid-input-secret",
  "missing-input-secret",
  "internal-error",
]);

export function getTurnstileSiteKey(): string | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  return siteKey && secret ? siteKey : null;
}

/**
 * Validate Cloudflare Turnstile `x-captcha-response` when configured.
 * - Neither key set: no-op pass-through (dev/tests).
 * - Only one key set: fail closed with 503.
 * - Both set: verify against Cloudflare siteverify (success, hostname, action).
 */
export const requireAuthTurnstile: MiddlewareHandler = async (c, next) => {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secret = env.TURNSTILE_SECRET_KEY?.trim();

  if (!siteKey && !secret) return next();

  const unavailable = () =>
    c.json(
      {
        detail: {
          error: "TURNSTILE_UNAVAILABLE",
          message: "Security verification is unavailable. Please try again shortly.",
        },
      },
      503,
    );

  if (!siteKey || !secret) return unavailable();

  const rejected = () =>
    c.json(
      {
        detail: {
          error: "TURNSTILE_FAILED",
          message: "Security verification failed. Please try again.",
        },
      },
      400,
    );

  const token = c.req.header("x-captcha-response")?.trim();
  if (!token || token.length > 2048) return rejected();

  try {
    const response = await fetch(VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret,
        response: token,
        remoteip: c.req.header("cf-connecting-ip"),
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return unavailable();

    const result = (await response.json()) as {
      success?: boolean;
      hostname?: string;
      action?: string;
      "error-codes"?: string[];
    };

    if (!result.success && result["error-codes"]?.some((code) => UNAVAILABLE_CODES.has(code))) {
      return unavailable();
    }

    const expectedHostname = new URL(env.FRONTEND_URL).hostname;
    if (
      result.success !== true ||
      result.hostname !== expectedHostname ||
      result.action !== "auth"
    ) {
      return rejected();
    }
  } catch (error) {
    console.error("[auth] Turnstile verification unavailable", error);
    return unavailable();
  }

  return next();
};
