// The hosted Databricks agent's runner, inside its Databricks Sandbox. It
// holds the agent's key, stays connected to the Buzz community, answers its
// owner's mentions with Genie, a coding harness (Claude Code, Codex, Pi) or an
// Omnigent agent (in Omnigent sessions, on Sandboxes Omnigent runs), and posts
// replies as the agent: with the owner's Buzz open or closed.
// Databricks stops the Sandbox 24 hours after it starts; the owner's Buzz
// starts it (and this runner) again when it's open.
//
//   node runner.mjs keygen       make (or read) the agent's key; prints {"pubkey"}
//   node runner.mjs profile      publish the agent's profile from config.json
//   node runner.mjs start        start `serve` in the background unless it's running
//   node runner.mjs serve        the runner itself
//   node runner.mjs stop         stop it
//   node runner.mjs interrupt <channel> <root>   stop a conversation's turn; prints true/false
//   node runner.mjs status       prints status.json, plus whether it's running and when the Sandbox started
//   node runner.mjs ask <text>   answers once with the configured Genie or harness (a diagnostic)
//   node runner.mjs mcp <tools.json>        the Databricks tools bridge for a harness (./bridge.ts)
//   node runner.mjs mcp-names <tools.json>  its tool names, for Pi's allowlist
import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { Genie } from "@dbx/core/api/genie";
import { resultBlock } from "@dbx/core/result";
import { generateSecretKey, getPublicKey, type NostrEvent, verifyEvent } from "nostr-tools/pure";
import { answerMarkdown, GenieOne } from "../../genie/src/genie-one";
import { harnessLabel, RESULT_PROMPT, remoteNote } from "../src/remote";
import { DEFAULT_OMNIGENT_AGENT, Omnigent, omnigentAgentLabel } from "../src/omnigent";
import { type Admission, admission, CHAT_KINDS, teammateTools, channelKind, contextFilters, type Conversation, conversationOf, mentionsAgent, plainText, profileTemplate, replyTemplate, splitMessage, turnPrompt } from "./buzz";
import { genieOneStep, genieStatusStep, rateLimitStep } from "../src/activity";
import { OUTSIDER_TEXT, OutsiderNotes } from "../src/outsider";
import { type ToolChoice, toolLabels } from "../src/capabilities";
import { Observer, RunnerActivity, type TurnActivity } from "./activity";
import { bridgeTools, serveBridge } from "./bridge";
import { sandboxService, sandboxToken } from "./databricks";
import { runLocalTurn } from "./harness";
import { Typing } from "./typing";
import { HttpRelay, usesDatabricksAuth } from "./http";
import { ensureDirs, paths, readConfig, readJsonFile, readSecretKey, readState, type RunnerConfig, sandboxStartedAt, saveSecretKey, turnPidPath, writeJson, writeState } from "./store";
import { gatewayMcpPath, McpClient, resultText } from "@dbx/core/api/mcp";
import { BRIDGE_TAG, SLACK_TOOLS } from "../src/slack";
import { type BridgeState, SlackBridge, SlackToolError } from "./slack-bridge";

const TURN_TIMEOUT_MS = 30 * 60_000;
const PROFILE_ABOUT = "A Databricks agent in its own Databricks Sandbox.";
const SLACK_ABOUT = "Bridges Slack conversations into Buzz, from its own Databricks Sandbox.";
const SLACK_POLL_MS = 15_000;
/** Slack's rate limits are the owner's, shared with their other Slack tools: slower with many conversations, and after failures. */
const slackPollMs = (conversations: number, failures: number) => Math.min(5 * 60_000, Math.max(SLACK_POLL_MS, conversations * 3_000) * 2 ** Math.min(failures, 4));

/** The relay's own key (NIP-11 `self`), which signs channel metadata; undefined when it can't be read. */
async function relayKey(relay: HttpRelay): Promise<string | undefined> {
  try {
    // Through the app's proxy too, when the relay is a Databricks App (NIP-11 needs no NIP-98, so none is sent).
    const { "x-buzz-authorization": _none, ...signIn } = await relay.headers("");
    const response = await fetch(relay.target, {
      headers: { accept: "application/nostr+json", "user-agent": "buzz-slack-bridge/1", ...(signIn.authorization?.startsWith("Bearer ") && signIn) },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    // Not `pubkey`: that's the admin's contact key.
    const info = (await response.json()) as { self?: unknown };
    const key = typeof info.self === "string" ? info.self : undefined;
    return key && /^[0-9a-f]{64}$/.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The agent's profile; a Slack bridge's carries the tag other bridges find it by. */
const profileOf = (config: RunnerConfig) =>
  profileTemplate({
    name: config.name,
    ...(config.picture && { picture: config.picture }),
    about: config.kind === "slack" ? SLACK_ABOUT : PROFILE_ABOUT,
    authTag: config.authTag,
    ...(config.kind === "slack" && { tags: [["t", BRIDGE_TAG]] }),
  });

function log(line: string) {
  try {
    if (existsSync(paths.log) && statSync(paths.log).size > 5 * 1024 * 1024) truncateSync(paths.log, 0);
  } catch {}
  appendFileSync(paths.log, `${new Date().toISOString()} ${line}\n`);
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("serve");
  } catch {
    return false;
  }
}

const runnerPid = () => {
  const pid = Number(existsSync(paths.pid) ? readFileSync(paths.pid, "utf8") : "");
  return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : undefined;
};

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    console.error(`No ${what} yet.`);
    process.exit(2);
  }
  return value;
}

const connect = (config: RunnerConfig, secret: Uint8Array) =>
  new HttpRelay(config.relay, secret, config.authTag, log, {
    ...(config.relayEndpoint && { endpoint: config.relayEndpoint }),
    ...(usesDatabricksAuth(config) && { bearer: sandboxToken }),
  });

// ── Turns ──

const omnigentAgentOf = (config: RunnerConfig) => config.omnigentAgent || DEFAULT_OMNIGENT_AGENT;

/** What answers for this agent, for its log. */
const engineLabel = (config: RunnerConfig) =>
  config.kind === "slack"
    ? "Slack bridge"
    : config.kind === "genie" ? "Genie" : config.kind === "omnigent" ? `Omnigent · ${config.omnigentLabel ?? omnigentAgentLabel(omnigentAgentOf(config))}` : harnessLabel(config.harness);

/** For an Omnigent agent, in place of the Sandbox note: where it runs, and what happens to its last message. */
const OMNIGENT_NOTE = [
  "<omnigent-session>",
  "You are running as an Omnigent agent in an Omnigent session on a Databricks Sandbox. Your owner can open this session in Omnigent and see your work.",
  "Your final message in each turn is posted to the Buzz conversation as your reply, so make it the answer itself, written for the people there. You don't have Buzz's own tools in this session.",
  "Never print secrets into the conversation.",
  "</omnigent-session>",
].join("\n");

type Teammate = Extract<Admission, { as: "teammate" }>;

/** Why an agent can't take a teammate's request at all, if it can't: it can't drop to the tools the rule allows. */
function teammateRefusal(config: RunnerConfig, who: Teammate): string | undefined {
  if (config.kind === "sandbox") return config.harness === "claude" ? undefined : `${harnessLabel(config.harness)} can't run without a shell, so this agent takes only its owner's requests.`;
  if (config.kind === "genie") {
    const id = config.genieSpace ? `genie:${config.genieSpace}` : "genie-one";
    return who.tools?.includes(id) ? undefined : `${config.genieLabel ?? "Genie One"} answers with my owner's data access, which they haven't shared for teammates' requests.`;
  }
  return "An Omnigent agent works with everything its owner can use, so it takes only its owner's requests.";
}

function systemPrompt(config: RunnerConfig, pubkey: string, who?: Teammate): string {
  const tools = config.kind === "sandbox" ? (config.tools ?? []) : [];
  return [
    `<identity>You are ${config.name} (pubkey ${pubkey}), an agent in Buzz, a chat app, owned by ${config.owner}.</identity>`,
    "People mention you in channels, threads and Solo chats; each mention is a turn. Messages in the conversation you haven't seen arrive with the mention, as JSON. Your final message is posted as your reply in that conversation: make it the answer itself, in Markdown, written for the people there, without saying that you're posting it.",
    config.kind === "omnigent" ? OMNIGENT_NOTE : remoteNote(config.harness, "standard", who ? teammateTools(tools, who) : tools, who && { ...(who.requester && { requester: who.requester }) }),
    RESULT_PROMPT,
    config.instructions.trim() ? `<agent-instructions>\n${config.instructions.trim()}\n</agent-instructions>` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function names(relay: HttpRelay, pubkeys: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!pubkeys.length) return found;
  for (const event of await relay.query([{ kinds: [0], authors: pubkeys, limit: pubkeys.length * 2 }]).catch(() => [])) {
    try {
      const profile = JSON.parse(event.content) as { name?: string; display_name?: string };
      const name = profile.display_name || profile.name;
      if (name && !found.has(event.pubkey)) found.set(event.pubkey, String(name).slice(0, 80));
    } catch {}
  }
  return found;
}

/** The bridge config for a Sandbox agent's Databricks tools (only `tools` of them, for a teammate's turn). */
const toolsOf = (config: RunnerConfig, agent: string, tools: readonly ToolChoice[] = config.tools ?? []) => ({ tools, agent, ...(config.workspaceId && { workspaceId: config.workspaceId }) });

async function genieAnswer(config: RunnerConfig, question: string, conversationId: string | undefined, signal: AbortSignal, activity?: TurnActivity): Promise<{ text: string; conversation: string }> {
  const service = sandboxService(config.workspaceId);
  const space = config.genieSpace;
  if (!space) {
    activity?.step({ tool: "Asking Genie One", target: question });
    let shown = 0;
    const answer = await new GenieOne(service).ask(question, {
      ...(conversationId && { conversationId }),
      signal,
      // Genie One's own timeline ("Thinking: …", "Running SQL: …"), each step once.
      onProgress: (steps) => {
        for (const line of steps.slice(shown)) activity?.step(genieOneStep(line));
        shown = Math.max(shown, steps.length);
      },
      // Waits while Databricks rate-limits Genie One; a question asked again starts its timeline over.
      onRetry: (notice) => {
        activity?.step(rateLimitStep(notice));
        if (notice.restarted) shown = 0;
      },
    });
    const parts = [answerMarkdown(answer)];
    if (answer.status === "incomplete") parts.push("_Genie One stopped early; this may be partial._");
    const sql = answer.sql[answer.sql.length - 1];
    if (sql) parts.push(`\`\`\`sql\n${sql.trim()}\n\`\`\``);
    if (answer.deepLink) parts.push(`[Explore in Databricks](${answer.deepLink})`);
    return { text: parts.filter(Boolean).join("\n\n") || "Genie One had no answer.", conversation: answer.conversationId };
  }
  const client = await service.ready();
  const label = config.genieLabel ?? "Genie";
  activity?.step({ tool: `Asking ${label}`, target: question });
  let status = "";
  const answer = await new Genie(client).answer(space, question, {
    ...(conversationId && { conversationId }),
    signal,
    onUpdate: (message) => {
      if (message.status === status) return;
      status = message.status;
      activity?.step(genieStatusStep(label, status));
    },
  });
  const parts: string[] = [];
  if (answer.text) parts.push(answer.text);
  if (answer.result?.columns.length) parts.push(resultBlock(answer.result));
  if (answer.sql) parts.push(`\`\`\`sql\n${answer.sql.trim()}\n\`\`\``);
  if (answer.message.status !== "COMPLETED") parts.push(`Genie stopped with status ${answer.message.status}${answer.error ? `: ${answer.error}` : ""}.`);
  if (answer.suggestions.length) parts.push(`_You could also ask:_ ${answer.suggestions.slice(0, 3).map((q) => `“${q}”`).join(" · ")}`);
  const link = service.workspaceUrl(Genie.webPath(space, answer.message.conversation_id));
  if (link) parts.push(`[Open in Genie](${link})`);
  return { text: parts.join("\n\n") || "Genie had no answer.", conversation: answer.message.conversation_id };
}

/**
 * An Omnigent agent's answer, in the conversation's Omnigent session (made on
 * its first turn, with Buzz's instructions in its first message, since a
 * built-in Omnigent agent takes no system prompt of its own). Stop interrupts
 * the session's work.
 */
async function omnigentAnswer(
  config: RunnerConfig,
  input: Readonly<{ session?: string; title: string; prompt: string; preamble: string; signal: AbortSignal; activity?: TurnActivity; onSession?: (id: string) => void }>,
): Promise<{ text: string; session: string }> {
  const client = await sandboxService(config.workspaceId).ready();
  const omnigent = new Omnigent(client, config.workspaceId);
  const result = await omnigent.turn({
    ...(input.session && { session: input.session }),
    agent: omnigentAgentOf(config),
    title: input.title,
    text: (fresh) => (fresh ? `${input.preamble}\n\n${input.prompt}` : input.prompt),
    signal: input.signal,
    onStep: (step) => {
      log(`  ${step.tool}${step.target ? ` · ${step.target}` : ""}`);
      input.activity?.step(step);
    },
    onThought: (text) => input.activity?.thought(text),
    ...(input.onSession && { onSession: input.onSession }),
  });
  // Where to find the session, on its first reply (a note that it's waiting for approval has its own link).
  const link = result.fresh && !result.waiting ? `\n\n[Open in Omnigent](${omnigent.webUrl(result.session)})` : "";
  return { text: `${result.text}${link}`, session: result.session };
}

/** Marks a conversation's running Omnigent turn, so `interrupt` can stop it. */
const omnigentTurnPath = (conversation: string) => `${turnPidPath(conversation)}.omnigent`;

/**
 * A Slack bridge (./slack-bridge.ts): a pass over its conversations every few
 * seconds, as its owner in Slack. It takes no requests.
 */
async function serveSlack(config: RunnerConfig, secret: Uint8Array) {
  const pubkey = getPublicKey(secret);
  const startedAt = Date.now();
  let lastActivity = Date.now();
  let lastError: string | undefined;
  log(`starting as ${pubkey.slice(0, 12)}… (Slack bridge, ${config.slack?.conversations.length ?? 0} conversations)`);
  const relay = connect(config, secret);
  const state = readState();
  const saved = readJsonFile<Partial<BridgeState>>(paths.slack, {});
  const bridgeState: BridgeState = { conversations: {}, ...saved };
  // Slack's MCP server, as the owner: the Sandbox's own Databricks sign-in.
  const slackTools = new McpClient(await sandboxService(config.workspaceId).ready(), gatewayMcpPath(SLACK_TOOLS));
  const slack = async (tool: string, args: Readonly<Record<string, unknown>>) => {
    const result = await slackTools.callTool(tool, args, { timeoutMs: 120_000 });
    const text = resultText(result);
    if (result.isError) throw new SlackToolError(text.slice(0, 300) || `${tool} failed`);
    return text;
  };
  let keyMissing = false;
  const bridge = new SlackBridge({
    relay,
    slack,
    pubkey,
    owner: config.owner,
    // Read again each pass until it's known; private conversations wait for it.
    relayKey: async () => {
      const key = await relayKey(relay);
      if (!key && !keyMissing) log("couldn't read the relay's key: private conversations wait for it");
      keyMissing = !key;
      return key;
    },
    conversations: config.slack?.conversations ?? [],
    state: bridgeState,
    save: () => writeJson(paths.slack, bridgeState),
    log,
  });
  const status = () =>
    writeJson(
      paths.status,
      { pid: process.pid, pubkey, connected: relay.ready, active: 0, startedAt: new Date(startedAt).toISOString(), lastActivity: new Date(lastActivity).toISOString(), slack: bridge.status(), ...(lastError && { lastError }) },
      0o644,
    );
  const profileKey = JSON.stringify([config.name, config.picture ?? "", "slack"]);
  const publishProfile = async () => {
    if (state.profile === profileKey) return;
    try {
      await relay.publish(profileOf(config));
      state.profile = profileKey;
      writeState(state);
    } catch (error) {
      log(`profile not published yet: ${(error as Error).message}`);
    }
  };
  let stopping = false;
  let moved = 0;
  let failures = 0;
  const pass = async () => {
    await publishProfile();
    try {
      await bridge.tick();
      lastError = undefined;
      // A pass where every conversation failed counts as a failure, for backing off.
      const statuses = bridge.status();
      failures = statuses.length && statuses.every((conversation) => conversation.error) ? failures + 1 : 0;
    } catch (error) {
      lastError = (error as Error).message ?? String(error);
      failures++;
      log(`pass failed: ${lastError}`);
    }
    // Activity is a message moved, so Buzz can find a quiet moment to give the Sandbox a fresh day.
    if (bridge.moved !== moved) {
      moved = bridge.moved;
      lastActivity = Date.now();
    }
    status();
    if (!stopping) setTimeout(() => void pass(), slackPollMs(config.slack?.conversations.length ?? 0, failures));
  };
  status();
  void pass();
  process.on("SIGTERM", () => {
    stopping = true;
    // A send in flight is already marked, so it won't go twice after the restart.
    writeJson(paths.slack, bridgeState);
    relay.close();
    process.exit(0);
  });
}

async function serve() {
  ensureDirs();
  const config = need(readConfig(), "config.json");
  const secret = need(readSecretKey(), "agent key");
  const pubkey = getPublicKey(secret);
  writeFileSync(paths.pid, String(process.pid));
  if (config.kind === "slack") return serveSlack(config, secret);
  const state = readState();
  const handled = new Set(state.handled);
  const outsiderNotes = new OutsiderNotes();
  const channels = new Map<string, { at: number; kind: { type?: string; solo: boolean } }>();
  const queues = new Map<string, Promise<void>>();
  const startedAt = Date.now();
  let active = 0;
  let lastActivity = Date.now();
  let lastError: string | undefined;
  log(`starting as ${pubkey.slice(0, 12)}… (${engineLabel(config)}, ${config.availability})`);
  const relay = connect(config, secret);
  // Each turn's steps and thinking: a log for the Activity tab, and frames for the owner's Buzz.
  const activities = new RunnerActivity(paths.activity, new Observer(relay, secret, config.owner, log));
  // Typing while it works, which is how Buzz on a phone (and everyone else in the channel) sees it working.
  const typing = new Typing((template) => relay.publish(template), log);
  const labels = toolLabels(config.tools ?? []);

  const save = () => writeState({ ...state, handled: [...handled] });
  const status = () =>
    writeJson(paths.status, { pid: process.pid, pubkey, connected: relay.ready, active, startedAt: new Date(startedAt).toISOString(), lastActivity: new Date(lastActivity).toISOString(), since: state.since, ...(lastError && { lastError }) }, 0o644);

  async function kindOf(channel: string) {
    const known = channels.get(channel);
    if (known && Date.now() - known.at < 10 * 60_000) return known.kind;
    const [metadata] = await relay.query([{ kinds: [39000], "#d": [channel], limit: 1 }]);
    const kind = channelKind(metadata);
    channels.set(channel, { at: Date.now(), kind });
    return kind;
  }

  async function post(conversation: Conversation, text: string, notify?: string | readonly string[]) {
    for (const part of splitMessage(text)) await relay.publish(replyTemplate({ conversation, content: part, authTag: config.authTag, ...(notify && { notify }) }));
  }

  async function answer(event: NostrEvent, conversation: Conversation, signal: AbortSignal, activity: TurnActivity, who?: Teammate): Promise<string> {
    // A teammate's turns keep a session of their own, so neither side resumes what the other's turns saw.
    const sessionKey = who ? `${conversation.key}#teammate:${who.requester ?? "unknown"}` : conversation.key;
    const saved = state.sessions[sessionKey];
    if (config.kind === "genie") {
      const tag = config.genieSpace ? `genie:${config.genieSpace}` : "genie-one";
      const continued = saved?.harness === tag ? saved.id : undefined;
      const result = await genieAnswer(config, plainText(event.content) || "What can I ask you about?", continued, signal, activity);
      state.sessions[sessionKey] = { harness: tag, id: result.conversation, at: event.created_at };
      return result.text;
    }
    const tag = config.kind === "omnigent" ? `omnigent:${omnigentAgentOf(config)}` : config.harness;
    const session = saved?.harness === tag ? saved : undefined;
    // The conversation's messages this harness session hasn't seen.
    const filters = contextFilters(conversation);
    const found = (await relay.query(filters)).filter(
      (e) => e.id !== event.id && CHAT_KINDS.includes(e.kind) && e.created_at <= event.created_at && e.tags.some((t) => t[0] === "h" && t[1] === conversation.channel),
    );
    const unseen = found.filter((e) => e.created_at > (session?.at ?? 0) && e.pubkey !== pubkey).sort((a, b) => a.created_at - b.created_at);
    const context = unseen.slice(-12);
    const prompt = turnPrompt({ event, conversation, agent: pubkey, context, total: unseen.length, names: await names(relay, [...new Set([event.pubkey, ...context.map((e) => e.pubkey)])]), scope: config.scope });
    // Tests run the runner against a local relay without a harness.
    if (process.env.BUZZ_RUNNER_ECHO === "1")
      return `echo: ${plainText(event.content)} | ${conversation.key} | context ${context.length} | ${prompt.length} chars${who ? ` | teammate ${who.requester ?? "unknown"} | tools ${teammateTools(config.tools ?? [], who).map((tool) => tool.id).join(",") || "none"}` : ""}`;
    if (config.kind === "omnigent") {
      const marker = omnigentTurnPath(conversation.key);
      writeFileSync(marker, session?.id ?? "");
      // Stop, from `interrupt` in another process, leaves a file; the turn's signal ends with it.
      const stop = new AbortController();
      const watch = setInterval(() => existsSync(`${turnPidPath(conversation.key)}.stopped`) && stop.abort(new DOMException("Stopped", "AbortError")), 1000);
      try {
        const result = await omnigentAnswer(config, {
          ...(session && { session: session.id }),
          title: `Buzz · ${config.name} · #${conversation.channel}`,
          prompt,
          preamble: systemPrompt(config, pubkey),
          signal: AbortSignal.any([signal, stop.signal]),
          activity,
          onSession: (id) => {
            state.sessions[sessionKey] = { harness: tag, id, at: session?.at ?? 0 };
            writeFileSync(marker, id);
            save();
          },
        });
        state.sessions[sessionKey] = { harness: tag, id: result.session, at: event.created_at };
        return result.text;
      } finally {
        clearInterval(watch);
        rmSync(marker, { force: true });
      }
    }
    const tools = who ? teammateTools(config.tools ?? [], who) : (config.tools ?? []);
    const result = await runLocalTurn({
      harness: config.harness,
      model: config.model,
      // A hosted agent runs unattended: always each harness's guarded mode (a teammate's turn: no shell or files).
      permissions: "standard",
      ...(who && { teammate: true }),
      ...(session && { session: { id: session.id } }),
      prompt,
      system: systemPrompt(config, pubkey, who),
      signal,
      pidFile: turnPidPath(conversation.key),
      ...(tools.length && { tools: toolsOf(config, pubkey, tools) }),
      onStep: (tool, target) => {
        log(`  ${tool}${target ? ` · ${target}` : ""}`);
        activity.tool(tool, target);
      },
      onThought: (text) => activity.thought(text),
      onSession: (id) => {
        state.sessions[sessionKey] = { harness: config.harness, id, at: session?.at ?? 0 };
        save();
      },
    });
    state.sessions[sessionKey] = { harness: config.harness, id: result.session, at: event.created_at };
    return result.text;
  }

  async function turn(event: NostrEvent, conversation: Conversation, who?: Teammate) {
    const stopped = `${turnPidPath(conversation.key)}.stopped`;
    rmSync(stopped, { force: true });
    active++;
    lastActivity = Date.now();
    status();
    log(`mention ${event.id.slice(0, 8)} in ${conversation.key}`);
    const activity = activities.start({ eventId: event.id, channel: conversation.channel, ...(conversation.key !== conversation.channel && { root: conversation.root }), request: plainText(event.content), labels });
    const stopTyping = typing.start(conversation, event);
    let outcome: "done" | "stopped" | "error" = "done";
    try {
      const text = await answer(event, conversation, AbortSignal.timeout(TURN_TIMEOUT_MS), activity, who);
      await post(conversation, text);
      log(`replied in ${conversation.key}`);
    } catch (error) {
      if (existsSync(stopped)) {
        outcome = "stopped";
        log(`stopped in ${conversation.key}`);
      } else {
        lastError = (error as Error).message ?? String(error);
        outcome = "error";
        log(`turn failed: ${lastError}`);
        await post(conversation, `I couldn't finish that: ${lastError}`, config.owner).catch((e) => log(`couldn't post the failure: ${e.message}`));
      }
    } finally {
      // After the reply, so Buzz stops showing the agent working once it's there.
      stopTyping();
      await activity.end(outcome, outcome === "error" ? lastError : undefined);
      rmSync(stopped, { force: true });
      active--;
      lastActivity = Date.now();
      state.since = Math.max(state.since, event.created_at);
      save();
      status();
    }
  }

  function onEvent(event: NostrEvent) {
    if (handled.has(event.id) || !verifyEvent(event) || !mentionsAgent(event, pubkey)) return;
    handled.add(event.id);
    // The requester gate first (off without trust rules), then Buzz's owner rule.
    const admitted = admission(event, config.owner, config.trust);
    if (admitted.as === "outsider") {
      log(`ignored ${event.id.slice(0, 8)}: not from the owner`);
      // Say so once instead of going silent; nothing else runs.
      void tellOutsider(event).catch((error: Error) => log(`couldn't tell ${event.pubkey.slice(0, 8)} that only the owner's requests are taken: ${error.message}`));
      return;
    }
    const who = admitted.as === "teammate" ? admitted : undefined;
    const refused = who && teammateRefusal(config, who);
    if (who) log(`mention ${event.id.slice(0, 8)} is ${who.requester?.slice(0, 8) ?? "an unnamed requester"}'s, through ${who.app.slice(0, 8)}: a teammate's turn${refused ? " this agent can't take" : ""}`);
    // Routed in arrival order (a Solo chat or DM is one conversation), then one turn at a time per conversation.
    routing = routing.then(async () => {
      const channel = event.tags.find((t) => t[0] === "h")?.[1];
      if (!channel) return;
      const conversation = conversationOf(event, config.scope, await kindOf(channel).catch(() => ({ solo: false })));
      if (!conversation) return;
      if (refused) {
        // Said in the conversation, with the owner tagged; nothing runs.
        await post(conversation, `I can't take this request here: ${refused}`, config.owner).catch((error: Error) => log(`couldn't say why: ${error.message}`));
        return;
      }
      const next = (queues.get(conversation.key) ?? Promise.resolve()).then(() => turn(event, conversation, who));
      queues.set(conversation.key, next.catch(() => {}));
    });
  }
  let routing: Promise<void> = Promise.resolve();

  /** Tells someone other than the owner, once per conversation an hour, that this agent only takes its owner's requests. */
  async function tellOutsider(event: NostrEvent) {
    if (event.pubkey === pubkey) return;
    const channel = event.tags.find((t) => t[0] === "h")?.[1];
    if (!channel) return;
    const conversation = conversationOf(event, config.scope, await kindOf(channel).catch(() => ({ solo: false })));
    if (!conversation || !outsiderNotes.take(pubkey, event.pubkey, conversation.key)) return;
    await post(conversation, OUTSIDER_TEXT, [event.pubkey, config.owner]);
    log(`told ${event.pubkey.slice(0, 8)} in ${conversation.key} that only the owner's requests are taken`);
  }

  // The profile, until the relay takes it (it may admit the agent only once its owner's listing exists).
  const profileKey = JSON.stringify([config.name, config.picture ?? ""]);
  const publishProfile = async () => {
    if (state.profile === profileKey) return;
    try {
      await relay.publish(profileOf(config));
      state.profile = profileKey;
      save();
      log("published the profile");
    } catch (error) {
      log(`profile not published yet: ${(error as Error).message}`);
      setTimeout(() => void publishProfile(), 60_000).unref();
    }
  };
  void publishProfile();

  // Mentions since the last one handled (catching up after a sleep), then live ones.
  const since = state.since ? state.since - 5 : Math.floor(Date.now() / 1000) - 60;
  relay.watch({ kinds: CHAT_KINDS, "#p": [pubkey] }, since, onEvent);
  status();
  setInterval(status, 30_000).unref();

  if (config.availability === "sleep") {
    setInterval(() => {
      const idle = Date.now() - lastActivity > config.idleMinutes * 60_000;
      // The owner's Buzz keeps the agent awake while it's open (it touches this file).
      const heartbeat = existsSync(paths.awake) ? statSync(paths.awake).mtimeMs : 0;
      if (active || !idle || Date.now() - heartbeat < 10 * 60_000) return;
      log("idle with the owner's Buzz closed; stopping the Sandbox until Buzz wakes it");
      save();
      relay.close();
      execFile("databricks", ["api", "post", `/api/2.0/sandboxes/${config.sandbox}/stop`, "--json", "{}"], (error) => {
        if (error) log(`couldn't stop the Sandbox: ${error.message}`);
        process.exit(0);
      });
    }, 60_000).unref();
  }
  process.on("SIGTERM", () => {
    save();
    relay.close();
    process.exit(0);
  });
}

// ── Commands ──

async function main() {
  const [command, ...args] = process.argv.slice(2);
  // The tools bridge is started by a harness, in any Sandbox; it keeps to stdin, stdout and stderr.
  // Both exit when done: idle HTTP connections would otherwise keep them alive.
  if (command === "mcp") {
    await serveBridge(need(args[0], "a tools config"));
    process.exit(0);
  }
  if (command === "mcp-names") {
    const names = (await bridgeTools(need(args[0], "a tools config"), AbortSignal.timeout(120_000))).map((tool) => `,${tool.name}`).join("");
    process.stdout.write(names, () => process.exit(0));
    return;
  }
  ensureDirs();
  switch (command) {
    case "keygen": {
      let secret = readSecretKey();
      if (!secret) {
        secret = generateSecretKey();
        saveSecretKey(secret);
      }
      console.log(JSON.stringify({ pubkey: getPublicKey(secret) }));
      return;
    }
    case "profile": {
      const config = need(readConfig(), "config.json");
      const relay = connect(config, need(readSecretKey(), "agent key"));
      await relay.publish(profileOf(config));
      const state = readState();
      writeState({ ...state, profile: JSON.stringify([config.name, config.picture ?? ""]) });
      console.log("published");
      return;
    }
    case "start": {
      if (runnerPid()) return console.log("running");
      const out = openSync(paths.log, "a");
      const child = spawn(process.execPath, [process.argv[1]!, "serve"], { detached: true, stdio: ["ignore", out, out] });
      child.unref();
      writeFileSync(paths.pid, String(child.pid));
      return console.log("started");
    }
    case "stop": {
      const pid = runnerPid();
      if (pid) {
        process.kill(pid, "SIGTERM");
        // Wait for it to go, so a start right after doesn't find it still running.
        for (let i = 0; i < 50 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
        if (alive(pid)) process.kill(pid, "SIGKILL");
      }
      return console.log(pid ? "stopped" : "not running");
    }
    case "interrupt": {
      const [channel = "", root = ""] = args;
      for (const key of [`${channel}/${root}`, channel]) {
        const file = turnPidPath(key);
        // An Omnigent turn: the runner interrupts the session when it sees the file.
        if (existsSync(omnigentTurnPath(key))) {
          writeFileSync(`${file}.stopped`, "");
          return console.log("true");
        }
        const pid = Number(existsSync(file) ? readFileSync(file, "utf8") : "");
        if (!pid) continue;
        writeFileSync(`${file}.stopped`, "");
        try {
          process.kill(-pid, "SIGTERM");
          return console.log("true");
        } catch {}
      }
      return console.log("false");
    }
    case "status": {
      const pid = runnerPid();
      // What the runner last wrote, unless it was another run (before a restart, or a moment after one).
      const written = existsSync(paths.status) ? JSON.parse(readFileSync(paths.status, "utf8")) : {};
      const saved = pid && written.pid === pid ? written : {};
      const bootedAt = sandboxStartedAt();
      return console.log(JSON.stringify({ ...saved, running: Boolean(pid), ...(bootedAt && { bootedAt }) }));
    }
    case "ask": {
      // Answers one question without the relay, to check Genie or the harness from inside the Sandbox.
      const config = need(readConfig(), "config.json");
      const question = args.join(" ") || "Say hello in one short sentence.";
      if (config.kind === "slack") return console.log("A Slack bridge takes no questions.");
      if (config.kind === "genie") return console.log((await genieAnswer(config, question, undefined, AbortSignal.timeout(TURN_TIMEOUT_MS))).text);
      if (config.kind === "omnigent") {
        const result = await omnigentAnswer(config, { title: `Buzz · ${config.name} · diagnostic`, prompt: question, preamble: systemPrompt(config, "diagnostic"), signal: AbortSignal.timeout(TURN_TIMEOUT_MS) });
        return console.log(result.text);
      }
      const result = await runLocalTurn({
        harness: config.harness,
        model: config.model,
        permissions: "standard",
        prompt: question,
        system: systemPrompt(config, "diagnostic"),
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
        pidFile: turnPidPath("ask"),
        ...(config.tools?.length && { tools: toolsOf(config, "") }),
        onStep: (tool, target) => console.error(`step: ${tool}${target ? ` · ${target}` : ""}`),
      });
      return console.log(result.text);
    }
    case "serve":
      return serve();
    default:
      console.error("usage: runner.mjs keygen|profile|start|serve|stop|interrupt|status|ask|mcp|mcp-names");
      process.exit(2);
  }
}

main().catch((error) => {
  log(`fatal: ${error?.stack ?? error}`);
  console.error(error?.message ?? error);
  process.exit(1);
});
