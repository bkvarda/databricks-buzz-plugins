// BuzzApp's own HTTP server: a path with no route. By default it shows the status page (and /api/status its JSON); with
// apiNotFound, an unknown /api/ path answers a JSON 404, so a client asking an app without that route yet can tell.
import { afterEach, describe, expect, it } from "vitest";
import { BuzzApp } from "../plugins/agents/app/sdk";

const started: BuzzApp[] = [];

async function serve(options: { apiNotFound?: boolean }): Promise<string> {
  // (No identity secret: refresh stops at once, and nothing reaches Databricks but the early whoami, which fails quietly.)
  const app = new BuzzApp({ ...options, port: 0, env: {}, log: () => {} });
  app.route("/api/known", () => ({ json: { ok: true } }));
  await app.start();
  started.push(app);
  const server = (app as unknown as { server: import("node:http").Server }).server;
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

afterEach(async () => {
  for (const app of started.splice(0)) {
    app.stop();
    const server = (app as unknown as { server?: import("node:http").Server }).server;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }
});

describe("a path with no route", () => {
  it("shows the status page by default, even under /api/", async () => {
    const base = await serve({});
    const reply = await fetch(`${base}/api/nothing-here`);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-type")).toMatch(/text\/html/);
  });

  it("answers an unknown /api/ path with a JSON 404 when apiNotFound is on", async () => {
    const base = await serve({ apiNotFound: true });
    for (const method of ["GET", "POST"]) {
      const reply = await fetch(`${base}/api/feedback?x=1`, { method, ...(method === "POST" && { body: "{}" }) });
      expect(reply.status).toBe(404);
      expect(reply.headers.get("content-type")).toMatch(/application\/json/);
      expect(await reply.json()).toEqual({ error: `No route ${method} /api/feedback.` });
    }
  });

  it("takes only /api/status itself as the status, not a path that starts with it", async () => {
    const base = await serve({ apiNotFound: true });
    for (const path of ["/api/status2", "/api/statusx/y"]) {
      const reply = await fetch(`${base}${path}`);
      expect(reply.status).toBe(404);
      expect(await reply.json()).toEqual({ error: `No route GET ${path}.` });
    }
  });

  it("still serves its routes, /api/status and the status page with apiNotFound on", async () => {
    const base = await serve({ apiNotFound: true });
    expect(await (await fetch(`${base}/api/known`)).json()).toEqual({ ok: true });
    const status = await fetch(`${base}/api/status`);
    expect(status.status).toBe(200);
    expect(await status.json()).toHaveProperty("state");
    expect(await (await fetch(`${base}/api/status/`)).json()).toHaveProperty("state");
    for (const path of ["/", "/anything", "/apiary"]) {
      const page = await fetch(`${base}${path}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toMatch(/text\/html/);
    }
  });
});
