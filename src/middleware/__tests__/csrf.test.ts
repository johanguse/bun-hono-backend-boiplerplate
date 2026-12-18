import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { env } from "../../lib/env";
import { csrfMiddleware } from "../csrf";

function buildApp() {
  const app = new Hono();
  app.use("*", csrfMiddleware);
  app.get("/api/v1/items", (c) => c.json({ ok: true }));
  app.post("/api/v1/items", (c) => c.json({ created: true }));
  app.post("/api/v1/webhooks/stripe", (c) => c.json({ received: true }));
  return app;
}

describe("csrfMiddleware", () => {
  it("allows safe GET requests with session cookies", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/items", {
      headers: { cookie: "ba_session=abc" },
    });
    expect(res.status).toBe(200);
  });

  it("rejects cookie-authenticated POST without Origin", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/items", {
      method: "POST",
      headers: { cookie: "ba_session=abc" },
    });
    expect(res.status).toBe(403);
  });

  it("rejects cookie-authenticated POST with untrusted Origin", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/items", {
      method: "POST",
      headers: {
        cookie: "ba_session=abc",
        origin: "https://evil.example.com",
      },
    });
    expect(res.status).toBe(403);
  });

  it("allows cookie-authenticated POST from configured FRONTEND_URL", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/items", {
      method: "POST",
      headers: {
        cookie: "ba_session=abc",
        origin: new URL(env.FRONTEND_URL).origin,
      },
    });
    expect(res.status).toBe(200);
  });

  it("exempts Bearer token requests", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/items", {
      method: "POST",
      headers: {
        cookie: "ba_session=abc",
        authorization: "Bearer token",
        origin: "https://evil.example.com",
      },
    });
    expect(res.status).toBe(200);
  });

  it("exempts webhook endpoints", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/webhooks/stripe", {
      method: "POST",
      headers: { cookie: "ba_session=abc" },
    });
    expect(res.status).toBe(200);
  });
});
