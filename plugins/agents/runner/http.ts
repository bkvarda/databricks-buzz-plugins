// The community relay over HTTP, as Buzz's own agent processes use it
// (src/buzz-mcp/node.ts in buzz-app): every request is NIP-98 signed by the
// agent and carries the owner's NIP-OA attestation in `x-auth-tag`, which is
// how the relay admits an agent key. Mentions arrive by polling `/query`.
//
// A relay behind the Databricks Apps proxy (a Buzz relay hosted as a
// Databricks App) needs Databricks sign-in on every request: the proxy owns
// `Authorization`, so the request carries a Databricks bearer token there
// and the NIP-98 event in `X-Buzz-Authorization`, which the app's front moves
// back for the relay. The relay may sign in clients under another URL than
// the app's (a laptop tunnel's, `ws://127.0.0.1:3737`): NIP-98 names the
// relay's own URL, and requests go to `endpoint`.
import { createHash, randomUUID } from "node:crypto";
import { type EventTemplate, finalizeEvent, type NostrEvent } from "nostr-tools/pure";

export type Filter = Readonly<Record<string, unknown>>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** NIP-01 reasons about the agent or the relay rather than the event. */
const SYSTEMIC = /^(rate-limited|error|restricted|blocked|auth-required):/;

/** The NIP-01 reason in a relay's error body (`{"accepted":false,"message":"invalid: …"}`), or "". */
function reasonOf(text: string): string {
  try {
    const body = JSON.parse(text) as { message?: unknown; error?: unknown };
    const reason = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : "";
    return reason.trim();
  } catch {
    return "";
  }
}

/** How requests reach the relay. */
export type RelayRoute = Readonly<{
  /** Where requests go, when that isn't the relay's own URL (a Databricks App behind a tunnel URL). */
  endpoint?: string;
  /** A Databricks bearer token for a relay behind the Databricks Apps proxy; NIP-98 then goes in X-Buzz-Authorization. */
  bearer?: () => string | Promise<string>;
}>;

/** Whether a relay URL is a Databricks App, whose proxy wants Databricks sign-in. */
export const isDatabricksApp = (url: string) => {
  try {
    return /\.databricksapps\.com$/i.test(new URL(url.replace(/^ws/, "http")).hostname);
  } catch {
    return false;
  }
};

/**
 * Whether requests carry the owner's Databricks token: only when they go to a Databricks App (whose
 * proxy wants it), never to any other host, and not when `relayAuth` is "nostr".
 */
export const usesDatabricksAuth = (config: Readonly<{ relay: string; relayEndpoint?: string; relayAuth?: "nostr" }>) =>
  config.relayAuth !== "nostr" && isDatabricksApp(config.relayEndpoint ?? config.relay);

export class HttpRelay {
  /** The relay's own URL, as NIP-98 names it. */
  readonly base: string;
  /** Where requests are sent. */
  readonly target: string;
  /** True once a request has gone through; false after one fails. */
  ready = false;
  private watching = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    readonly url: string,
    private readonly secretKey: Uint8Array,
    private readonly authTag: readonly string[],
    private readonly log: (line: string) => void,
    private readonly route: RelayRoute = {},
  ) {
    this.base = url.replace(/^ws/, "http").replace(/\/+$/, "");
    this.target = (route.endpoint ?? url).replace(/^ws/, "http").replace(/\/+$/, "");
  }

  /** Headers for a request to the relay: Databricks sign-in for an app's proxy, then the NIP-98 header. */
  async headers(nip98: string): Promise<Record<string, string>> {
    if (!this.route.bearer) return { authorization: nip98 };
    return { authorization: `Bearer ${await this.route.bearer()}`, "x-buzz-authorization": nip98 };
  }

  sign(template: EventTemplate): NostrEvent {
    return finalizeEvent(template, this.secretKey);
  }

  private async post(path: string, body: string): Promise<unknown> {
    const url = `${this.base}${path}`;
    const auth = this.sign({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: "", tags: [["u", url], ["method", "POST"], ["payload", sha256(body)], ["nonce", randomUUID()]] });
    const response = await fetch(`${this.target}${path}`, {
      method: "POST",
      headers: {
        ...(await this.headers(`Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64")}`)),
        "content-type": "application/json",
        "x-auth-tag": JSON.stringify(this.authTag),
      },
      body,
      // The Apps proxy sends a request it won't let through to its sign-in page: that's a failure, not the page.
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    if (!response.ok) {
      this.ready = false;
      // A refusal of this one event can come with an error status: "invalid:" or "pow:", or a bad request or one too large.
      // Anything about the agent (not a member, blocked, not signed in), a timeout, a rate limit or a server error isn't: it's retried in order.
      // It refuses a sign-in it won't take with a redirect, or (to a client that isn't a browser) a bare 401 with no reason.
      const refusedSignIn = (response.status >= 300 && response.status < 400) || (response.status === 401 && !!this.route.bearer && !reasonOf(text));
      const reason = refusedSignIn ? `auth-required: ${this.route.bearer ? "the relay's Databricks App didn't take this Databricks sign-in" : "the relay wants a sign-in this agent doesn't have"}` : reasonOf(text);
      const status = response.status;
      const refused = /^(invalid|pow):/.test(reason) || ((status === 400 || status === 413) && !SYSTEMIC.test(reason));
      throw Object.assign(new Error(`${status} ${(reason || text).slice(0, 300)}`.trim()), { status, reason, ...(refused && { refused: true }) });
    }
    this.ready = true;
    return JSON.parse(text);
  }

  /** Publishes as the agent, with the owner's attestation (and `ms` on channel messages, as Buzz does). */
  async publish(template: EventTemplate): Promise<NostrEvent> {
    const tags = template.tags.filter((tag) => tag[0] !== "auth" && tag[0] !== "ms");
    if (tags.some((tag) => tag[0] === "h")) tags.push(["ms", String(Date.now() % 1000)]);
    tags.push([...this.authTag]);
    const event = this.sign({ ...template, tags });
    let reply: { accepted?: boolean; message?: string };
    try {
      reply = (await this.post("/events", JSON.stringify(event))) as typeof reply;
    } catch (error) {
      if (String((error as { reason?: unknown }).reason ?? "").startsWith("duplicate")) return event;
      throw error;
    }
    if (!reply.accepted && !reply.message?.startsWith("duplicate")) {
      const transient = SYSTEMIC.test(reply.message ?? "");
      throw Object.assign(new Error(reply.message || "The community refused the event."), { ...(!transient && { refused: true }) });
    }
    return event;
  }

  async query(filters: readonly Filter[]): Promise<NostrEvent[]> {
    if (!filters.length) return [];
    const events = await this.post("/query", JSON.stringify(filters));
    return Array.isArray(events) ? (events as NostrEvent[]) : [];
  }

  /**
   * Polls `filter` for new events every `intervalMs`, from `since` on, each
   * event once. A refused or failed poll backs off; a rate limit waits as long
   * as the relay asks.
   */
  watch(filter: Filter, since: number, onEvent: (event: NostrEvent) => void, intervalMs = 3000): () => void {
    const seen = new Set<string>();
    let from = since;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (this.closed) return;
      let delay = intervalMs;
      try {
        // Overlap a few seconds: events can share a second or arrive late.
        const events = await this.query([{ ...filter, since: from - 5 }]);
        failures = 0;
        for (const event of events.sort((a, b) => a.created_at - b.created_at)) {
          if (seen.has(event.id)) continue;
          seen.add(event.id);
          // Never past now: a far-future created_at (a skewed clock, or a
          // signer's choice) would move the cursor past every later event.
          from = Math.max(from, Math.min(event.created_at, Math.floor(Date.now() / 1000)));
          onEvent(event);
        }
        if (seen.size > 2000) for (const id of [...seen].slice(0, 1000)) seen.delete(id);
      } catch (error) {
        const message = (error as Error).message ?? String(error);
        const retry = /retry in (\d+)s/.exec(message);
        delay = retry ? Number(retry[1]) * 1000 : Math.min(60_000, intervalMs * 2 ** ++failures);
        this.log(`poll failed (${message.slice(0, 160)}); next in ${Math.round(delay / 1000)}s`);
      }
      if (!this.closed) {
        timer = setTimeout(() => void tick(), delay);
        this.watching.add(timer);
      }
    };
    void tick();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }

  close() {
    this.closed = true;
    for (const timer of this.watching) clearTimeout(timer);
  }
}
