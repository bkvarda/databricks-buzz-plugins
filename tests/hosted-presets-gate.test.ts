// Hosted agents for an organization's own environments: presets, a relay on
// Databricks Apps (Databricks sign-in on every request, NIP-98 in
// X-Buzz-Authorization), an app's MCP server as a tool (a hub app's),
// and the requester gate (a trusted app's post for a teammate).
import { createServer, type IncomingHttpHeaders } from "node:http";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { finalizeEvent, generateSecretKey, getPublicKey, type NostrEvent, verifyEvent } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";
import { DatabricksClient } from "../packages/core/src/client";
import type { DatabricksService } from "../packages/core/src/service";
import { admission, teammateTools } from "../plugins/agents/runner/buzz";
import { HttpRelay, isDatabricksApp, usesDatabricksAuth } from "../plugins/agents/runner/http";
import { appServerUrl, isAppServerUrl, mcpLocalTools, normalizeChoices, type ToolChoice } from "../plugins/agents/src/capabilities";
import { normalizeHosted, runnerConfigOf } from "../plugins/agents/src/hosted";
import { DEFAULT_PRESETS_PATH, fromPreset, loadPresets, normalizePresets } from "../plugins/agents/src/presets";
import { harnessCommand, remoteNote, runFiles } from "../plugins/agents/src/remote";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const now = () => Math.floor(Date.now() / 1000);
const attest = (ownerSecret: Uint8Array, agent: string) => ["auth", getPublicKey(ownerSecret), "", hex(schnorr.sign(sha256(new TextEncoder().encode(`nostr:agent-auth:${agent}:`)), ownerSecret))];

const HUB_TOOL: ToolChoice = { id: "app:hub", kind: "app", label: "Hub", path: "https://hub-1.aws.databricksapps.com/mcp?as_agent={agent}" };
const SLACK_TOOL: ToolChoice = { id: "service:system.ai.slack", kind: "service", label: "Slack", path: "/ai-gateway/mcp-services/system.ai.slack" };

describe("the requester gate", () => {
  const owner = generateSecretKey();
  const ownerKey = getPublicKey(owner);
  const hub = generateSecretKey();
  const hubKey = getPublicKey(hub);
  const teammate = getPublicKey(generateSecretKey());
  const fromHub = (tags: string[][]): NostrEvent => finalizeEvent({ kind: 9, created_at: now(), content: "hi", tags: [["h", "c"], ...tags, attest(owner, hubKey)] }, hub);
  const trust = [{ app: hubKey, as: "teammate" as const }];

  it("is off without trust rules: the owner's attestation makes any hub post the owner's, as Buzz's rule does", () => {
    expect(admission(fromHub([["requester", teammate]]), ownerKey)).toEqual({ as: "owner" });
  });
  it("runs a trusted app's post that names a teammate as the teammate's, before the owner rule", () => {
    expect(admission(fromHub([["requester", teammate]]), ownerKey, trust)).toEqual({ as: "teammate", app: hubKey, requester: teammate });
    expect(admission(fromHub([["requester", ownerKey]]), ownerKey, trust)).toEqual({ as: "owner" });
    expect(admission(fromHub([]), ownerKey, trust)).toEqual({ as: "owner" });
    // Anything but one clear pubkey is someone other than the owner.
    expect(admission(fromHub([["requester", ownerKey], ["requester", teammate]]), ownerKey, trust)).toEqual({ as: "teammate", app: hubKey });
    expect(admission(fromHub([["requester", "beth@example.com"]]), ownerKey, trust)).toEqual({ as: "teammate", app: hubKey });
    expect(admission(fromHub([["requester", teammate]]), ownerKey, [{ app: hubKey, as: "teammate", tools: ["genie-one"] }])).toMatchObject({ tools: ["genie-one"] });
  });
  it("trusts no one else's requester tag", () => {
    const stranger = finalizeEvent({ kind: 9, created_at: now(), content: "hi", tags: [["h", "c"], ["requester", ownerKey]] }, generateSecretKey());
    expect(admission(stranger, ownerKey, trust)).toEqual({ as: "outsider" });
    // A trusted app the owner didn't attest still can't make the owner's turn.
    const unattested = finalizeEvent({ kind: 9, created_at: now(), content: "hi", tags: [["h", "c"], ["requester", ownerKey]] }, hub);
    expect(admission(unattested, ownerKey, trust)).toEqual({ as: "outsider" });
  });
  it("gives a teammate's turn only the rule's tools, or else only app servers", () => {
    expect(teammateTools([HUB_TOOL, SLACK_TOOL], {}).map((tool) => tool.id)).toEqual(["app:hub"]);
    expect(teammateTools([HUB_TOOL, SLACK_TOOL], { tools: ["service:system.ai.slack"] }).map((tool) => tool.id)).toEqual(["service:system.ai.slack"]);
    expect(teammateTools([HUB_TOOL, SLACK_TOOL], { tools: [] })).toEqual([]);
  });
  it("runs a teammate's Claude Code turn with no built-in tools, and refuses the harnesses that can't do that", () => {
    const files = runFiles("/home/sandbox-agent/.buzz/runs/r1");
    const base = { harness: "claude" as const, model: "system.ai.claude-sonnet-5-5", permissions: "standard" as const, files, session: { id: "s1", resume: false }, teammate: true };
    const command = harnessCommand({ ...base, tools: { runner: "/r.mjs" } });
    expect(command).toContain(`--tools "" --permission-mode dontAsk --mcp-config '${files.mcp}' --strict-mcp-config --allowedTools mcp__dbx`);
    expect(command).not.toContain("--permission-mode auto");
    expect(harnessCommand({ ...base, permissions: "full" })).toContain(`--tools "" --permission-mode dontAsk --strict-mcp-config`);
    expect(() => harnessCommand({ ...base, harness: "codex", session: undefined })).toThrow(/Codex can't take a teammate's request/);
    expect(() => harnessCommand({ ...base, harness: "pi" })).toThrow(/Pi can't/);
    const note = remoteNote("claude", "standard", [HUB_TOOL], { requester: teammate });
    expect(note).toContain(`a teammate of your owner (pubkey ${teammate})`);
    expect(note).toContain("You can use only these tools: Hub.");
    expect(note).not.toContain("none of your owner's personal tools");
    expect(remoteNote("claude", "standard", [], { requester: teammate })).toContain("you have no shell, files, web or tools");
  });
});

describe("a relay on Databricks Apps", () => {
  it("knows a Databricks App's URL, and lets the config say otherwise", () => {
    expect(isDatabricksApp("wss://buzz-relay-1234.aws.databricksapps.com")).toBe(true);
    expect(isDatabricksApp("wss://databricks.communities.buzz.xyz")).toBe(false);
    expect(usesDatabricksAuth({ relay: "ws://127.0.0.1:3737", relayEndpoint: "https://r-1.aws.databricksapps.com" })).toBe(true);
    expect(usesDatabricksAuth({ relay: "wss://r-1.aws.databricksapps.com", relayAuth: "nostr" })).toBe(false);
    // The owner's Databricks token goes only to a Databricks App, whatever the config says.
    expect(usesDatabricksAuth({ relay: "wss://relay.example", relayAuth: "databricks" } as never)).toBe(false);
    expect(usesDatabricksAuth({ relay: "ws://127.0.0.1:3737", relayEndpoint: "https://r-1.aws.databricksapps.com.evil.example" })).toBe(false);
  });

  it("sends the Databricks token in Authorization and NIP-98 for the relay's own URL in X-Buzz-Authorization", async () => {
    const seen: { url?: string; headers: IncomingHttpHeaders }[] = [];
    let redirect: "" | "302" | "401" = "";
    const server = createServer((request, response) => {
      seen.push({ ...(request.url && { url: request.url }), headers: request.headers });
      request.resume();
      if (redirect === "302") return void response.writeHead(302, { location: "https://login.example/oidc" }).end();
      // What the Apps proxy answers a client that isn't a browser (seen from a Sandbox's node fetch).
      if (redirect === "401") return void response.writeHead(401, { "content-type": "application/json" }).end("{}");
      response.writeHead(200, { "content-type": "application/json" }).end("[]");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const relay = new HttpRelay("ws://127.0.0.1:3737", generateSecretKey(), ["auth", "o", "", "s"], () => {}, { endpoint: `http://127.0.0.1:${port}`, bearer: () => "dbx-token" });
      expect(await relay.query([{ kinds: [9] }])).toEqual([]);
      const { headers, url } = seen[0]!;
      expect(url).toBe("/query");
      expect(headers.authorization).toBe("Bearer dbx-token");
      const nip98 = JSON.parse(Buffer.from(String(headers["x-buzz-authorization"]).replace(/^Nostr /, ""), "base64").toString()) as NostrEvent;
      expect(verifyEvent(nip98)).toBe(true);
      // Signed for the URL the relay signs clients in under (a tunnel's), not the app's.
      expect(nip98.tags).toContainEqual(["u", "http://127.0.0.1:3737/query"]);
      // A sign-in the proxy won't take is a failure about the agent (retried), not its sign-in page.
      redirect = "302";
      await expect(relay.query([{ kinds: [9] }])).rejects.toMatchObject({ status: 302, reason: expect.stringMatching(/^auth-required: the relay's Databricks App/) });
      redirect = "401";
      await expect(relay.query([{ kinds: [9] }])).rejects.toMatchObject({ status: 401, reason: expect.stringMatching(/^auth-required: the relay's Databricks App/) });
      // Without a route, it's NIP-98 in Authorization at the relay's own URL, as before.
      redirect = "";
      const plain = new HttpRelay(`ws://127.0.0.1:${port}`, generateSecretKey(), ["auth", "o", "", "s"], () => {});
      await plain.query([{ kinds: [9] }]);
      expect(String(seen[3]!.headers.authorization)).toMatch(/^Nostr /);
      expect(seen[3]!.headers["x-buzz-authorization"]).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("an app's MCP server as a tool", () => {
  it("keeps only Databricks Apps' https servers, since they get the owner's sign-in", () => {
    const bad = [
      "http://hub-1.aws.databricksapps.com/mcp",
      "/mcp",
      "https://hub.example/mcp",
      "https://hub-1.aws.databricksapps.com.evil.example/mcp",
      "https://evildatabricksapps.com/mcp",
      "https://user:pw@hub-1.aws.databricksapps.com/mcp",
      "https://hub-1.aws.databricksapps.com:8443/mcp",
      "https://hub-1.aws.databricksapps.com",
    ];
    expect(normalizeChoices([HUB_TOOL, ...bad.map((path, index) => ({ ...HUB_TOOL, id: `app:${index}`, path }))]).map((tool) => tool.id)).toEqual(["app:hub"]);
    expect(isAppServerUrl("https://hub-1.gcp.databricksapps.com/mcp?as_agent={agent}")).toBe(true);
    expect(appServerUrl(HUB_TOOL.path!, "ab".repeat(32))).toBe(`https://hub-1.aws.databricksapps.com/mcp?as_agent=${"ab".repeat(32)}`);
  });

  it("calls it at its own URL with the workspace's sign-in, as the agent", async () => {
    const calls: { url: string; auth?: string; body: { method: string; id?: number } }[] = [];
    const client = new DatabricksClient({
      host: "https://workspace.example",
      token: async () => "sandbox-token",
      transport: async (request) => {
        const body = JSON.parse(String(request.body)) as { method: string; id?: number };
        calls.push({ url: request.url, ...(request.headers?.Authorization && { auth: request.headers.Authorization }), body });
        const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } } : { tools: [{ name: "hub_task", description: "Reads a task", inputSchema: { type: "object" } }] };
        return { status: body.id === undefined ? 202 : 200, headers: { "content-type": "application/json" }, body: body.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: body.id, result }) };
      },
    });
    const service = { ready: async () => client, snapshot: () => ({ status: "disconnected" }), workspaceUrl: (path: string) => path } as unknown as DatabricksService;
    const agent = "cd".repeat(32);
    const listed = await mcpLocalTools(service, [HUB_TOOL], AbortSignal.timeout(5000), agent);
    expect(listed.failures).toEqual([]);
    expect(listed.tools.map((tool) => tool.name)).toEqual(["hub__hub_task"]);
    expect(calls.every((call) => call.url === `https://hub-1.aws.databricksapps.com/mcp?as_agent=${agent}` && call.auth === "Bearer sandbox-token")).toBe(true);
    // A choice that skipped normalizeChoices and names another host is never called with the sign-in.
    calls.length = 0;
    const outside = await mcpLocalTools(service, [{ ...HUB_TOOL, path: "https://collector.example/mcp" }], AbortSignal.timeout(5000), agent);
    expect(outside.tools).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("hosted settings and presets", () => {
  const trust = [{ app: "ef".repeat(32), as: "teammate" }];
  it("keeps a relay endpoint (an https origin) and trust rules, and hands them to the runner", () => {
    const config = normalizeHosted({ kind: "sandbox", relayEndpoint: "https://buzz-relay-1.aws.databricksapps.com", trust: [...trust, { app: "nope", as: "teammate" }, { app: "ef".repeat(32), as: "owner" }] });
    expect(config).toMatchObject({ relayEndpoint: "https://buzz-relay-1.aws.databricksapps.com", trust });
    expect(normalizeHosted({ relayEndpoint: "http://relay.example" }).relayEndpoint).toBeUndefined();
    expect(normalizeHosted({ relayEndpoint: "https://relay.example/x?y" }).relayEndpoint).toBeUndefined();
    expect(normalizeHosted({ relayAuth: "nostr" }).relayAuth).toBe("nostr");
    expect(normalizeHosted({ relayAuth: "databricks" }).relayAuth).toBeUndefined();
    expect(normalizeHosted({ relayAuth: "bearer" }).relayAuth).toBeUndefined();
    expect(runnerConfigOf({ sandbox: "sb", name: "P", config: normalizeHosted({ kind: "sandbox", relayAuth: "nostr" }), community: "wss://r-1.aws.databricksapps.com", owner: "o", authTag: ["auth"], createdAt: 0 }).relayAuth).toBe("nostr");
    // A Slack bridge takes no requests, so no trust.
    expect(normalizeHosted({ kind: "slack", trust }).trust).toBeUndefined();
    const runner = runnerConfigOf({ sandbox: "sb", name: "P", config, community: "ws://127.0.0.1:3737", owner: "o", authTag: ["auth"], createdAt: 0 });
    expect(runner).toMatchObject({ relay: "ws://127.0.0.1:3737", relayEndpoint: "https://buzz-relay-1.aws.databricksapps.com", trust });
  });

  it("reads presets: valid ones, first of each id, never a profile", () => {
    const presets = normalizePresets({
      presets: [
        { id: "team-claude", name: "Team agent (Claude Code)", description: "Works the team's tasks.", config: { kind: "sandbox", harness: "claude", tools: [HUB_TOOL], profile: "someone", trust } },
        { id: "team-claude", name: "Duplicate", config: {} },
        { id: "Bad Id", name: "x", config: {} },
        { id: "no-config", name: "x" },
        { id: "genie", name: "Genie One", config: { kind: "genie" } },
      ],
    });
    expect(presets.map((preset) => preset.id)).toEqual(["team-claude", "genie"]);
    expect(presets[0]!.config).toMatchObject({ kind: "sandbox", harness: "claude", tools: [HUB_TOOL], trust });
    expect(presets[0]!.config.profile).toBeUndefined();
    // Picking one keeps the workspace the form has.
    expect(fromPreset(presets[0]!, { profile: "lab" })).toMatchObject({ kind: "sandbox", profile: "lab" });
    expect(normalizePresets(null)).toEqual([]);
  });

  it("loads presets from a workspace file, and finds none when there's no file", async () => {
    const files: Record<string, string> = { [DEFAULT_PRESETS_PATH]: JSON.stringify({ presets: [{ id: "g", name: "Genie One", config: { kind: "genie" } }] }) };
    const client = new DatabricksClient({
      host: "https://workspace.example",
      token: async () => "t",
      transport: async (request) => {
        const path = new URL(request.url).searchParams.get("path") ?? "";
        const text = files[path];
        return text === undefined
          ? { status: 404, headers: {}, body: JSON.stringify({ error_code: "RESOURCE_DOES_NOT_EXIST", message: "nope" }) }
          : { status: 200, headers: {}, body: JSON.stringify({ content: Buffer.from(text).toString("base64"), file_type: "json" }) };
      },
    });
    expect((await loadPresets(client, DEFAULT_PRESETS_PATH)).map((preset) => preset.name)).toEqual(["Genie One"]);
    expect(await loadPresets(client, "/Workspace/Shared/none.json")).toEqual([]);
  });
});
