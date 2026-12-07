// HttpRelay.watch: the poll cursor follows the events it delivers, but never
// past the current time, so one far-future event can't hide later ones.
import { createServer } from "node:http";
import { generateSecretKey, type NostrEvent } from "nostr-tools/pure";
import { afterEach, describe, expect, it } from "vitest";
import { HttpRelay } from "../plugins/agents/runner/http";

const now = () => Math.floor(Date.now() / 1000);
const event = (id: string, created_at: number) => ({ id, created_at, kind: 9, pubkey: "a".repeat(64), tags: [], content: id, sig: "b".repeat(128) }) as NostrEvent;

describe("HttpRelay.watch", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  async function relayWith(answer: (since: number, poll: number) => NostrEvent[]) {
    const sinces: number[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const [filter] = JSON.parse(body) as { since: number }[];
        sinces.push(filter!.since);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer(filter!.since, sinces.length)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const relay = new HttpRelay(`ws://127.0.0.1:${port}`, generateSecretKey(), ["auth", "o", "", "s"], () => {});
    closers.push(async () => {
      relay.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { relay, sinces };
  }

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(check()).toBe(true);
  };

  it("keeps the cursor at most at now after a far-future event, so a later event still comes", async () => {
    const start = now();
    const future = event("future", start + 365 * 24 * 3600);
    const later = event("later", start + 1);
    // The relay answers by since, as a real one does: an event older than since isn't sent.
    const { relay, sinces } = await relayWith((since, poll) => [future, ...(poll >= 2 ? [later] : [])].filter((e) => e.created_at >= since));
    const got: string[] = [];
    const stop = relay.watch({ kinds: [9] }, start - 60, (e) => got.push(e.id), 20);
    await until(() => got.length >= 2);
    stop();
    expect(got).toEqual(["future", "later"]);
    // Every poll after the far-future event asked from no later than now (less the overlap).
    for (const since of sinces.slice(1)) expect(since).toBeLessThanOrEqual(now() - 5 + 1);
  });

  it("still moves the cursor forward with ordinary events, and delivers each once", async () => {
    const start = now();
    const first = event("first", start - 30);
    const { relay, sinces } = await relayWith((since) => [first].filter((e) => e.created_at >= since));
    const got: string[] = [];
    const stop = relay.watch({ kinds: [9] }, start - 120, (e) => got.push(e.id), 20);
    await until(() => sinces.length >= 3);
    stop();
    expect(got).toEqual(["first"]);
    expect(sinces[0]).toBe(start - 125);
    expect(sinces[1]).toBe(first.created_at - 5);
  });
});
