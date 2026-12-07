// The runner's files in the Sandbox's persistent home (~/.buzz/agent):
//   key.json       the agent's secret key (0600); it never leaves the Sandbox
//   config.json    what the plugin activated it with
//   state.json     harness sessions per conversation, and the last event seen
//   runner.log / status.json / awake
// and, for this run of the Sandbox only, outside the home folder (Databricks
// clears it when the Sandbox stops, so a PID from before a restart, which may
// now be another process, is never trusted):
//   runner.pid     the runner's PID
//   turns/<key>    the PID of a conversation's running harness, for Stop
//   started        made by the first runner command after the Sandbox starts
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolChoice } from "../src/capabilities";
import type { Permissions, RemoteHarness } from "../src/remote";
import type { SlackConversation } from "../src/slack";

export const AGENT_DIR = process.env.BUZZ_AGENT_DIR ?? join(homedir(), ".buzz", "agent");
const RUN_DIR = process.env.BUZZ_AGENT_RUN_DIR ?? (process.env.BUZZ_AGENT_DIR ? join(AGENT_DIR, "run") : "/tmp/buzz-agent");
export const paths = {
  key: join(AGENT_DIR, "key.json"),
  config: join(AGENT_DIR, "config.json"),
  state: join(AGENT_DIR, "state.json"),
  turns: join(RUN_DIR, "turns"),
  pid: join(RUN_DIR, "runner.pid"),
  started: join(RUN_DIR, "started"),
  log: join(AGENT_DIR, "runner.log"),
  status: join(AGENT_DIR, "status.json"),
  /** Each turn's steps and thinking, for the plugin's Activity tab. */
  activity: join(AGENT_DIR, "activity.jsonl"),
  /** Touched by the owner's Buzz while it's open, so a sleeping agent stays awake. */
  awake: join(AGENT_DIR, "awake"),
  runs: join(AGENT_DIR, "runs"),
  /** A Slack bridge's channels and what it has posted and sent. */
  slack: join(AGENT_DIR, "slack.json"),
};

export type Availability = "always" | "sleep";

/**
 * Whose requests an agent takes besides its owner's (the requester gate, off
 * unless set): a post from a trusted app (a hub app's key) that names
 * someone else as its requester (a `requester` tag with their pubkey) runs as
 * that teammate's turn, with only `tools` (tool choice IDs; by default the
 * app MCP servers, such as the hub's own) and no shell or files.
 */
export type TrustRule = Readonly<{ app: string; as: "teammate"; tools?: readonly string[] }>;

export type RunnerConfig = Readonly<{
  /** The community relay, `wss://…`: the URL it signs agents in under. */
  relay: string;
  /** Where requests go when that's another address (a relay on Databricks Apps whose clients use a tunnel's URL). */
  relayEndpoint?: string;
  /** "databricks": the relay is behind the Databricks Apps proxy, so requests carry the Sandbox's Databricks token. Unset: when the endpoint is a Databricks App. */
  relayAuth?: "databricks" | "nostr";
  /** The requester gate: unset or empty, only the owner (and what they attested) is answered, as before. */
  trust?: readonly TrustRule[];
  /** The owner's pubkey (hex): only their mentions, or ones they attested, are answered. */
  owner: string;
  /** The owner's NIP-OA attestation tag, attached to everything the agent signs. */
  authTag: string[];
  name: string;
  picture?: string;
  /** "genie": Genie One or a Genie agent answers; "sandbox": a coding harness does; "omnigent": an Omnigent agent does, in Omnigent sessions; "slack": it bridges Slack conversations (./slack-bridge.ts). */
  kind: "genie" | "sandbox" | "omnigent" | "slack";
  /** A Slack bridge's conversations. */
  slack?: Readonly<{ conversations: readonly SlackConversation[] }>;
  /** The Omnigent agent's name (e.g. "claude-native-ui") and what it's called. */
  omnigentAgent?: string;
  omnigentLabel?: string;
  /** A Genie agent (space) to ask instead of Genie One, and its name. */
  genieSpace?: string;
  genieLabel?: string;
  harness: RemoteHarness;
  model: string;
  permissions: Permissions;
  instructions: string;
  scope: "thread" | "channel";
  availability: Availability;
  /** Minutes without work before a sleeping agent stops its Sandbox. */
  idleMinutes: number;
  /** This Sandbox's ID, for stopping itself. */
  sandbox: string;
  workspaceHost?: string;
  workspaceId?: string;
  /** A Sandbox agent's Databricks tools: Genie One, Genie agents and MCP servers. */
  tools?: ToolChoice[];
}>;

export type RunnerState = {
  /** Harness session per conversation key. */
  sessions: Record<string, { harness: string; id: string; at: number }>;
  /** created_at (seconds) of the newest mention handled, to catch up after sleeping. */
  since: number;
  /** IDs of events already answered, newest last. */
  handled: string[];
  /** The name and picture last published as the profile. */
  profile?: string;
};

export function ensureDirs() {
  for (const dir of [AGENT_DIR, RUN_DIR, paths.turns, paths.runs]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(paths.started)) writeFileSync(paths.started, "");
}

/** About when the Sandbox started: the first runner command after a start (the plugin runs one right away) leaves `started`. */
export function sandboxStartedAt(): string | undefined {
  try {
    return new Date(statSync(paths.started).mtimeMs).toISOString();
  } catch {
    return undefined;
  }
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Writes through a temp file, so a crash never leaves half a file. */
export function writeJson(path: string, value: unknown, mode = 0o600) {
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  renameSync(temp, path);
  chmodSync(path, mode);
}

export const readJsonFile = readJson;
export const readConfig = () => readJson<RunnerConfig | undefined>(paths.config, undefined);
export const readState = (): RunnerState => ({ sessions: {}, since: 0, handled: [], ...readJson<Partial<RunnerState>>(paths.state, {}) });
export const writeState = (state: RunnerState) => writeJson(paths.state, { ...state, handled: state.handled.slice(-500) });

export function readSecretKey(): Uint8Array | undefined {
  const saved = readJson<{ secret?: string } | undefined>(paths.key, undefined);
  return saved?.secret && /^[0-9a-f]{64}$/.test(saved.secret) ? Uint8Array.from(Buffer.from(saved.secret, "hex")) : undefined;
}

export function saveSecretKey(secret: Uint8Array) {
  if (existsSync(paths.key)) throw new Error("This Sandbox already has an agent key.");
  writeJson(paths.key, { secret: Buffer.from(secret).toString("hex") });
}

export const turnPidPath = (conversation: string) => join(paths.turns, Buffer.from(conversation).toString("base64url"));
export const clearTurn = (conversation: string) => rmSync(turnPidPath(conversation), { force: true });
