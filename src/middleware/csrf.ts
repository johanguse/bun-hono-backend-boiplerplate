import type { MiddlewareHandler } from "hono";
import { env } from "../lib/env";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const SESSION_COOKIE_RE = /(?:^|;\s*)(?:ba_session|access_token)=/;
const EXEMPT_PREFIXES = ["/api/v1/webhooks/", "/api/v1/payments/stripe-webhook"];

/**
 * Origin-based CSRF protection for cookie-authenticated mutations.
 * Bearer/API-key clients are exempt; Stripe webhooks verify cryptographic signatures.
 */
export const csrfMiddleware: MiddlewareHandler = async (c, next) => {
  if (!UNSAFE_METHODS.has(c.req.method.toUpperCase())) return next();
  if (EXEMPT_PREFIXES.some((prefix) => c.req.path.startsWith(prefix))) return next();
  if (c.req.header("authorization") || c.req.header("x-api-key")) return next();
  if (!SESSION_COOKIE_RE.test(c.req.header("cookie") ?? "")) return next();

  const origin = c.req.header("origin");
  let trustedOrigin: string;
  try {
    trustedOrigin = new URL(env.FRONTEND_URL).origin;
  } catch {
    return c.json({ detail: "Server origin configuration is invalid" }, 500);
  }

  let ownOrigin: string | null = null;
  try {
    ownOrigin = new URL(c.req.url).origin;
  } catch {
    ownOrigin = null;
  }

  if (!origin || (origin !== trustedOrigin && origin !== ownOrigin)) {
    return c.json({ detail: "Invalid request origin" }, 403);
  }

  return next();
};
