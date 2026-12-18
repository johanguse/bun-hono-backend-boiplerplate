import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../../lib/env";
import { getTurnstileSiteKey, requireAuthTurnstile } from "../turnstile";

function buildApp() {
  const app = new Hono();
  app.post("/protected", requireAuthTurnstile, (c) => c.json({ ok: true }));
  return app;
}

describe("requireAuthTurnstile", () => {
  const originalSiteKey = env.TURNSTILE_SITE_KEY;
  const originalSecret = env.TURNSTILE_SECRET_KEY;

  afterEach(() => {
    env.TURNSTILE_SITE_KEY = originalSiteKey;
    env.TURNSTILE_SECRET_KEY = originalSecret;
    vi.restoreAllMocks();
  });

  it("passes through when unconfigured", async () => {
    env.TURNSTILE_SITE_KEY = undefined;
    env.TURNSTILE_SECRET_KEY = undefined;
    expect(getTurnstileSiteKey()).toBeNull();

    const res = await buildApp().request("/protected", { method: "POST" });
    expect(res.status).toBe(200);
  });

  it("fails closed with 503 when only one key is configured", async () => {
    env.TURNSTILE_SITE_KEY = "site-key";
    env.TURNSTILE_SECRET_KEY = undefined;

    const res = await buildApp().request("/protected", { method: "POST" });
    expect(res.status).toBe(503);
  });

  it("rejects missing token when configured", async () => {
    env.TURNSTILE_SITE_KEY = "site-key";
    env.TURNSTILE_SECRET_KEY = "secret-key";
    expect(getTurnstileSiteKey()).toBe("site-key");

    const res = await buildApp().request("/protected", { method: "POST" });
    expect(res.status).toBe(400);
  });

  it("accepts a valid siteverify response", async () => {
    env.TURNSTILE_SITE_KEY = "site-key";
    env.TURNSTILE_SECRET_KEY = "secret-key";

    const hostname = new URL(env.FRONTEND_URL).hostname;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, hostname, action: "auth" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const res = await buildApp().request("/protected", {
      method: "POST",
      headers: { "x-captcha-response": "valid-token" },
    });
    expect(res.status).toBe(200);
  });
});
