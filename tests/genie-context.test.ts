// Genie agents in a Buzz conversation: Genie reads only the question it's sent, never the thread, so a new Genie
// conversation is shown the Buzz one so far (the kit's turn prompt) and a resumed one what's new since its last answer.
// Synthetic fixtures throughout: a fake harness kit with two threads, and Genie One / a Genie space stubbed at their
// ask/answer calls.
import * as ReactModule from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentType } from "@buzz/author";
import { bindReact } from "@dbx/core/react";
import { Genie } from "@dbx/core/api/genie";
import { GenieOne } from "../plugins/genie/src/genie-one";
import { GENIE_CONTEXT_CHARS, genieQuestion } from "../plugins/agents/src/genie-context";
import { Sessions } from "../plugins/agents/src/state";
import { registerTypes } from "../plugins/agents/src/types";
import { fakeService } from "./fake-workspace";

bindReact(ReactModule as never);

const OWNER = "1".repeat(64);
const GENIE_KEY = "a".repeat(64);
// Each thread's first message is its own task; the hand-off's head names a sibling task, as an initiative's does.
const THREADS: Record<string, string[]> = {
  "chan/t501": ["📌 **Task 501: Size the Lakebase POC**\nAcme asked how many CUs their 40 GB OLTP load needs."],
  "chan/t502": ["📌 **Task 502: Draft the Unity Catalog migration note**\nAcme wants the steps for moving 12 Hive tables."],
};
const HANDOFF = "Part of **Acme** (active). **237 (auto modes):** waiting on a spec.\n🤝 handed this off: please pick up what's left.";

/** A harness kit over THREADS: a cursor is how many of a thread's messages the session has been shown. */
function fakeKit() {
  const prompts: { key: string; cursor?: string }[] = [];
  const replies: { key: string; text: string }[] = [];
  let restored = 0;
  const kit = {
    conversation: async (delivery: { trigger: { root: string } }) => {
      const root = delivery.trigger.root;
      return { key: `chan/${root}`, channel: "chan", root, topLevel: false, where: "#acme" };
    },
    turnPrompt: async (delivery: { trigger: { event: { content: string } } }, conversation: { key: string }, options: { cursor?: string } = {}) => {
      prompts.push({ key: conversation.key, ...(options.cursor && { cursor: options.cursor }) });
      const thread = THREADS[conversation.key]!;
      const from = options.cursor ? Number(options.cursor) : 0;
      const shown = thread.slice(from).map((text, n) => `[message ${from + n + 1}] ${text}`);
      return {
        text: `<context>${conversation.key}</context>\n${shown.join("\n")}\n<event>${delivery.trigger.event.content}</event>\n<plugin-instructions>call signals_account first</plugin-instructions>`,
        cursor: String(thread.length),
        restore: () => void restored++,
      };
    },
    reply: async (_agent: unknown, conversation: { key: string }, text: string) => void replies.push({ key: conversation.key, text }),
    systemPrompt: async () => "",
    tools: () => ({}),
    standalonePrompt: (_agent: unknown, text: string) => text,
  };
  return { kit, prompts, replies, restoredCount: () => restored };
}

function setup() {
  const store = new Map<string, string>();
  const storage = { get: (k: string) => store.get(k) ?? null, set: async (k: string, v: string | null) => void (v === null ? store.delete(k) : store.set(k, v)), keys: () => [...store.keys()] };
  let type: AgentType | undefined;
  const agents = { storage, register: (registered: AgentType) => ((type = registered), () => {}) };
  const fake = fakeKit();
  registerTypes(agents as never, fake.kit as never, fakeService({} as never).service as never);
  // A mention in a thread; the turn's outcome is what Buzz waits on.
  const mention = async (config: Record<string, unknown>, root: string, content: string) => {
    let done: Promise<unknown> | undefined;
    await type!.run!({
      agent: { key: "agent-1", pubkey: GENIE_KEY, name: "Genie" },
      config,
      trigger: { type: "mention", root, event: { content, pubkey: OWNER } },
      signal: new AbortController().signal,
      acknowledged() {},
      workingUntil: (outcome: Promise<unknown>) => void (done = outcome),
    } as never);
    return done;
  };
  return { ...fake, mention, sessions: new Sessions(storage as never) };
}

afterEach(() => vi.restoreAllMocks());

describe("the question a Genie agent is asked", () => {
  it("is the request alone when there's nothing else to show", () => {
    expect(genieQuestion("How many CUs?", "  ", false)).toBe("How many CUs?");
    expect(genieQuestion("", "", false)).toBe("What can I ask you about?");
  });

  it("puts the conversation first and the request last, and says what's for other agents", () => {
    const question = genieQuestion("please pick up", "[message 1] Task 501", false);
    expect(question).toMatch(/^This question comes from a Buzz conversation\. The conversation so far, for context:\n\n\[message 1\] Task 501\n\n/);
    expect(question).toMatch(/for other agents; you don't have them\. Answer this message from it, about what it asks:\n\nplease pick up$/);
    expect(genieQuestion("and now?", "[message 3] more", true)).toMatch(/^New in this Buzz conversation since your last answer, for context:/);
  });

  it("keeps the conversation's start within GENIE_CONTEXT_CHARS", () => {
    const question = genieQuestion("please pick up", `FIRST ${"x".repeat(GENIE_CONTEXT_CHARS * 2)}`, false);
    expect(question.length).toBeLessThan(GENIE_CONTEXT_CHARS + 600);
    expect(question).toContain("FIRST x");
    expect(question).toContain("… (the rest of the conversation is left out)");
    expect(question.endsWith("please pick up")).toBe(true);
  });
});

describe("a Genie One agent in two threads", () => {
  const config = { kind: "genie-one" };

  it("shows each new conversation its own thread, then only what's new, in the same Genie One conversation", async () => {
    const { mention, prompts, replies, sessions } = setup();
    const asked: { question: string; conversationId?: string }[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question, options = {}) => {
      asked.push({ question, ...(options.conversationId && { conversationId: options.conversationId }) });
      const conversationId = options.conversationId ?? `g1-${asked.length}`;
      options.onStarted?.({ conversationId, responseId: "r" });
      return { conversationId, responseId: "r", status: "completed", text: `answer ${asked.length}`, markdown: `answer ${asked.length}`, steps: [], results: [], sql: [] };
    });
    await mention(config, "t501", `nostr:npub1${"q".repeat(58)} ${HANDOFF}`);
    await mention(config, "t502", `nostr:npub1${"q".repeat(58)} ${HANDOFF}`);

    // Each thread's question carries its own task, and not the other's; the request comes last.
    expect(asked[0]?.question).toContain("Task 501: Size the Lakebase POC");
    expect(asked[0]?.question).not.toContain("Task 502");
    expect(asked[1]?.question).toContain("Task 502: Draft the Unity Catalog migration note");
    expect(asked[1]?.question).not.toContain("Task 501");
    expect(asked[0]?.question.endsWith(HANDOFF)).toBe(true);
    expect(asked.map((a) => a.conversationId)).toEqual([undefined, undefined]);
    expect(prompts).toEqual([{ key: "chan/t501" }, { key: "chan/t502" }]);
    expect(replies.map((r) => r.key)).toEqual(["chan/t501", "chan/t502"]);
    expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "g1-1", genieOneCursor: "1" });
    expect(sessions.get("agent-1", "chan/t502")).toMatchObject({ genieOneConversationId: "g1-2", genieOneCursor: "1" });

    // A later mention in the first thread: Genie One's own conversation, shown only what came after its last answer.
    THREADS["chan/t501"]!.push("Ann: the load peaks at 9am.");
    try {
      await mention(config, "t501", "And at the 9am peak?");
    } finally {
      THREADS["chan/t501"]!.pop();
    }
    expect(prompts[2]).toEqual({ key: "chan/t501", cursor: "1" });
    expect(asked[2]?.conversationId).toBe("g1-1");
    expect(asked[2]?.question).toMatch(/^New in this Buzz conversation since your last answer/);
    expect(asked[2]?.question).toContain("[message 2] Ann: the load peaks at 9am.");
    expect(asked[2]?.question).not.toContain("Task 501: Size");
    expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "g1-1", genieOneCursor: "2" });
  });

  it("gives back the prompt's notes when Genie One never took the question, but not once it did", async () => {
    const { mention, restoredCount, sessions, replies } = setup();
    let take = false;
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (_question, options = {}) => {
      if (take) options.onStarted?.({ conversationId: "g1", responseId: "r" });
      throw new Error("Genie One is unavailable");
    });
    await mention(config, "t501", HANDOFF);
    expect(restoredCount()).toBe(1);
    expect(replies.at(-1)?.text).toMatch(/I couldn't finish that: Genie One is unavailable/);
    take = true;
    await mention(config, "t501", HANDOFF);
    expect(restoredCount()).toBe(1);
    // Nothing saved: the next turn starts a Genie One conversation that's shown the thread again.
    expect(sessions.get("agent-1", "chan/t501").genieOneCursor).toBeUndefined();
  });

  it("shows a session saved before cursors the thread once, in its Genie One conversation", async () => {
    const { mention, prompts, sessions } = setup();
    await sessions.set("agent-1", "chan/t501", { messages: [], genieOneConversationId: "old", updatedAt: 0 });
    const asked: { question: string; conversationId?: string }[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question, options = {}) => {
      asked.push({ question, ...(options.conversationId && { conversationId: options.conversationId }) });
      return { conversationId: "old", responseId: "r", status: "completed", text: "ok", markdown: "ok", steps: [], results: [], sql: [] };
    });
    await mention(config, "t501", HANDOFF);
    expect(prompts).toEqual([{ key: "chan/t501" }]);
    expect(asked[0]).toMatchObject({ conversationId: "old" });
    expect(asked[0]?.question).toContain("Task 501: Size the Lakebase POC");
    expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "old", genieOneCursor: "1" });
  });
});

describe("a Genie space agent", () => {
  const config = { kind: "custom", custom: { kind: "genie", target: "space-1", label: "Acme Genie" } };
  const answered = (conversationId: string) => ({ message: { conversation_id: conversationId, status: "COMPLETED" }, text: "ok", suggestions: [] }) as never;

  it("is shown its thread on a new conversation, then only what's new", async () => {
    const { mention, prompts, sessions } = setup();
    const asked: { space: string; question: string; conversationId?: string }[] = [];
    vi.spyOn(Genie.prototype, "answer").mockImplementation(async (space, question, options = {}) => {
      asked.push({ space, question, ...(options.conversationId && { conversationId: options.conversationId }) });
      options.onUpdate?.({ conversation_id: "gs-1", status: "COMPLETED" } as never);
      return answered("gs-1");
    });
    await mention(config, "t502", HANDOFF);
    expect(asked[0]).toMatchObject({ space: "space-1" });
    expect(asked[0]?.question).toContain("Task 502: Draft the Unity Catalog migration note");
    expect(asked[0]?.question.endsWith(HANDOFF)).toBe(true);
    expect(sessions.get("agent-1", "chan/t502")).toMatchObject({ genieConversationId: "gs-1", genieCursor: "1" });
    await mention(config, "t502", "Which tables first?");
    expect(prompts.at(-1)).toEqual({ key: "chan/t502", cursor: "1" });
    expect(asked[1]).toMatchObject({ conversationId: "gs-1" });
    expect(asked[1]?.question).not.toContain("Task 502: Draft");
    expect(asked[1]?.question.endsWith("Which tables first?")).toBe(true);
  });

  it("gives back the prompt's notes when the space never took the question", async () => {
    const { mention, restoredCount } = setup();
    vi.spyOn(Genie.prototype, "answer").mockRejectedValue(new Error("space not found"));
    await mention(config, "t502", HANDOFF);
    expect(restoredCount()).toBe(1);
  });
});
