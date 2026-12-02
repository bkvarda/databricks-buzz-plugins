// Genie agents in a Buzz conversation: Genie reads only the question it's sent, never the thread, so a new Genie
// conversation is asked with the thread's first message and the messages the kit's turn prompt carries, and a resumed
// one with what's new since its last answer, newest kept. Synthetic fixtures throughout: turn prompts made by Buzz's own
// formatter (stubs/genie-turn-prompts.json), a fake harness kit with two threads, Buzz's `read` output format, and
// Genie One / a Genie space stubbed at their ask/answer calls.
import { readFileSync } from "node:fs";
import * as ReactModule from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentType } from "@buzz/author";
import { bindReact } from "@dbx/core/react";
import { Genie } from "@dbx/core/api/genie";
import { GenieOne } from "../plugins/genie/src/genie-one";
import { CONTEXT_CHARS, genieQuestion, ROOT_CHARS, rootContent, turnContext } from "../plugins/agents/src/genie-context";
import { Sessions } from "../plugins/agents/src/state";
import { registerTypes } from "../plugins/agents/src/types";
import { fakeService } from "./fake-workspace";

bindReact(ReactModule as never);

// Made by Buzz's turnPrompt (block/buzz-app 9461be9, src/bundled/claude-code/prompt.ts) from synthetic messages.
const PROMPTS = JSON.parse(readFileSync(new URL("./stubs/genie-turn-prompts.json", import.meta.url), "utf8")) as Record<"short" | "long" | "resumed" | "request" | "rootId", string>;

describe("reading the kit's turn prompt", () => {
  it("finds the thread root and each message, with its author's name", () => {
    const short = turnContext(PROMPTS.short);
    expect(short.root).toBe(PROMPTS.rootId);
    expect(short.truncated).toBe(false);
    expect(short.messages.map((m) => [m.author, m.content])).toEqual([
      ["Ann", "📌 **Task 501: Size the Lakebase POC**\nAcme asked how many CUs their 40 GB <OLTP> load needs."],
      ["Ann", "Ann: the load peaks at 9am."],
      ["dddddddd", "Routine progress"],
    ]);
    // The kit's latest 12: the root fell out.
    const long = turnContext(PROMPTS.long);
    expect(long.truncated).toBe(true);
    expect(long.messages).toHaveLength(12);
    expect(long.messages.some((m) => m.id === PROMPTS.rootId)).toBe(false);
    expect(turnContext("no sections here")).toEqual({ messages: [], truncated: false });
  });

  it("reads the root's content from Buzz's read output", () => {
    const root = "a".repeat(64);
    const text = [
      `thread ${root} in chan`,
      `${root} from ${"4".repeat(64)} "Ann" tags [["p","${"5".repeat(64)}"]] at 2026-12-02T21:00Z: 📌 **Task 501: Size the Lakebase POC**`,
      "Acme asked how many CUs: 40 GB.",
      "",
      `${"9".repeat(64)} from ${"2".repeat(64)} "Hub" claimed owner ${"4".repeat(64)} at 2026-12-02T21:05Z: a later reply`,
      `Older replies remain; continue with {"thread":"${root}"}`,
    ].join("\n");
    expect(rootContent(text, root)).toBe("📌 **Task 501: Size the Lakebase POC**\nAcme asked how many CUs: 40 GB.");
    expect(rootContent(text, "b".repeat(64))).toBeUndefined();
  });
});

describe("the question a Genie agent is asked", () => {
  it("on a new conversation: the root, the other messages, then the request", () => {
    const question = genieQuestion(PROMPTS.request, turnContext(PROMPTS.short), { resumed: false });
    expect(question).toBe(
      [
        "This question comes from a thread in Buzz.",
        "The thread's first message:\n📌 **Task 501: Size the Lakebase POC**\nAcme asked how many CUs their 40 GB <OLTP> load needs.",
        "Messages in the thread:\nAnn: Ann: the load peaks at 9am.\n\ndddddddd: Routine progress",
        "Answer this message from it, about what it asks (tools or instructions it mentions are for other agents):\nPlease pick up the task.",
      ].join("\n\n"),
    );
    // The kit's routing lines and notes aren't Genie's.
    expect(question).not.toMatch(/IMPORTANT|Scope: thread|<mention>/);
  });

  it("carries a root the kit's latest 12 left out, when it's given, and says older messages aren't shown", () => {
    const context = turnContext(PROMPTS.long);
    const question = genieQuestion(PROMPTS.request, context, { resumed: false, root: "📌 **Task 501: Size the Lakebase POC**" });
    expect(question).toContain("The thread's first message:\n📌 **Task 501: Size the Lakebase POC**");
    expect(question).toContain("Messages in the thread (the latest; earlier ones aren't shown):\nAnn: Routine progress 0");
    expect(question).toContain("Ann: Routine progress 11");
    expect(question.endsWith(PROMPTS.request)).toBe(true);
  });

  it("on a resumed conversation: the newest messages kept within CONTEXT_CHARS, and no root", () => {
    const question = genieQuestion(PROMPTS.request, turnContext(PROMPTS.resumed), { resumed: true });
    expect(question).toMatch(/^This question comes from a thread in Buzz, where you answered before\.\n\nNew in the thread since your last answer \(the latest; 2 older ones left out; earlier ones aren't shown\):/);
    expect(question).toContain("Ann: Final agreed estimate: 42 units");
    expect(question).toContain(`Ann: ${"3".repeat(3500)}`);
    expect(question).toContain(`Ann: ${"2".repeat(3500)}`);
    expect(question).not.toContain("1".repeat(3500));
    expect(question).not.toContain("first message");
    // A root given on resume is one that couldn't be read before.
    expect(genieQuestion(PROMPTS.request, turnContext(PROMPTS.resumed), { resumed: true, root: "Task 501" })).toContain("The thread's first message, which you weren't shown before:\nTask 501");
    // One that couldn't be read is said to be missing, so Genie doesn't take another message for it.
    expect(genieQuestion(PROMPTS.request, turnContext(PROMPTS.long), { resumed: false, rootUnread: true })).toContain("The thread's first message, usually what it's about, couldn't be read this time");
    expect(question.length).toBeLessThan(CONTEXT_CHARS + 600);
  });

  it("clips the newest message and the root rather than leave them out, and is the request alone with nothing else", () => {
    const huge = { root: "r", messages: [{ id: "r", author: "Ann", content: "R".repeat(ROOT_CHARS * 2) }, { id: "m", author: "Bo", content: "N".repeat(CONTEXT_CHARS * 2) }], truncated: false };
    const question = genieQuestion("go", huge, { resumed: false });
    expect(question).toContain(`${"R".repeat(ROOT_CHARS)} …`);
    expect(question).toContain("Bo: NNN");
    expect(question.length).toBeLessThan(ROOT_CHARS + CONTEXT_CHARS + 500);
    expect(genieQuestion("How many CUs?", { messages: [], truncated: false }, { resumed: true })).toBe("How many CUs?");
    expect(genieQuestion("", { messages: [], truncated: false }, { resumed: false })).toBe("What can I ask you about?");
  });
});

// ── Turns, with a fake kit ──

const OWNER = "1".repeat(64);
const GENIE_KEY = "a".repeat(64);
const ROOTS = { t501: "5".repeat(63) + "1", t502: "5".repeat(63) + "2" };
type Message = { id: string; author: string; content: string };
// Each thread's first message is its own task; the hand-off's head names a sibling task, as an initiative's does.
const THREADS: Record<string, Message[]> = {
  t501: [{ id: ROOTS.t501, author: "Hub", content: "📌 **Task 501: Size the Lakebase POC**\nAcme asked how many CUs their 40 GB OLTP load needs." }],
  t502: [{ id: ROOTS.t502, author: "Hub", content: "📌 **Task 502: Draft the Unity Catalog migration note**\nAcme wants the steps for moving 12 Hive tables." }],
};
const HANDOFF = "Part of **Acme** (active). **237 (auto modes):** waiting on a spec.\n🤝 handed this off: please pick up what's left.";
const record = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

/** A harness kit over THREADS, with Buzz's prompt sections: a cursor is how many of a thread's messages the session has
 * been shown, and a prompt carries the latest 12 of the rest. */
function fakeKit() {
  const prompts: { root: string; cursor?: string }[] = [];
  const replies: { root: string; text: string }[] = [];
  const reads: string[] = [];
  let restored = 0;
  // How many of the next `read` calls fail, as a temporary Buzz error would.
  const failing = { reads: 0 };
  const kit = {
    conversation: async (delivery: { trigger: { root: keyof typeof ROOTS } }) => {
      const name = delivery.trigger.root;
      return { key: `chan/${name}`, channel: "chan", root: ROOTS[name], topLevel: false, where: "#acme" };
    },
    turnPrompt: async (delivery: { trigger: { event: { content: string } } }, conversation: { key: string; root: string }, options: { cursor?: string } = {}) => {
      const name = conversation.key.slice("chan/".length);
      prompts.push({ root: name, ...(options.cursor && { cursor: options.cursor }) });
      const thread = THREADS[name]!;
      const unseen = thread.slice(options.cursor ? Number(options.cursor) : 0);
      const shown = unseen.slice(-12);
      return {
        text: [
          shown.length
            ? `<thread-context>\n${record({ note: "…", total: thread.length + 1, truncated: shown.length < unseen.length, messages: shown.map((m) => ({ id: m.id, pubkey: "b".repeat(64), display_name: m.author, created_at: 1, content: m.content })) })}\n</thread-context>`
            : "",
          `<context>\nScope: thread\nSession scope: thread\nChannel: #acme\nThread root: ${conversation.root}\nAgent: ${GENIE_KEY}\nIMPORTANT: \`send\` replies in this thread.\n</context>`,
          `<buzz-event>\n${record({ content: delivery.trigger.event.content })}\n</buzz-event>`,
          "<plugin-instructions>call signals_account first</plugin-instructions>",
        ]
          .filter(Boolean)
          .join("\n\n"),
        cursor: String(thread.length),
        restore: () => void restored++,
      };
    },
    // Buzz's tools; `read` answers in its own format.
    tools: () => async (message: { id: unknown; params: { name: string; arguments: { thread: string } } }) => {
      const root = message.params.arguments.thread;
      reads.push(root);
      if (failing.reads > 0) {
        failing.reads--;
        throw new Error("temporary Buzz read failure");
      }
      const name = (Object.keys(ROOTS) as (keyof typeof ROOTS)[]).find((key) => ROOTS[key] === root)!;
      const [first, ...rest] = THREADS[name]!;
      const lines = [`thread ${root} in chan`, `${first!.id} from ${"4".repeat(64)} "${first!.author}" at 2026-12-02T21:00Z: ${first!.content}`];
      const last = rest.at(-1);
      if (last) lines.push(`${"9".repeat(64)} from ${"2".repeat(64)} "${last.author}" at 2026-12-02T21:05Z: ${last.content}`);
      return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: lines.join("\n") }] } };
    },
    reply: async (_agent: unknown, conversation: { key: string }, text: string) => void replies.push({ root: conversation.key.slice("chan/".length), text }),
    systemPrompt: async () => "",
    standalonePrompt: (_agent: unknown, text: string) => text,
  };
  return { kit, prompts, replies, reads, failing, restoredCount: () => restored };
}

function setup() {
  const store = new Map<string, string>();
  const storage = { get: (k: string) => store.get(k) ?? null, set: async (k: string, v: string | null) => void (v === null ? store.delete(k) : store.set(k, v)), keys: () => [...store.keys()] };
  let type: AgentType | undefined;
  const agents = { storage, register: (registered: AgentType) => ((type = registered), () => {}) };
  const fake = fakeKit();
  registerTypes(agents as never, fake.kit as never, fakeService({} as never).service as never);
  // A mention in a thread; resolves with the turn's outcome, which Buzz waits on.
  const mention = async (config: Record<string, unknown>, root: keyof typeof ROOTS, content: string, id?: string) => {
    let done: Promise<unknown> | undefined;
    await type!.run!({
      agent: { key: "agent-1", pubkey: GENIE_KEY, name: "Genie" },
      config,
      trigger: { type: "mention", root, event: { content, pubkey: OWNER, ...(id && { id }) } },
      signal: new AbortController().signal,
      acknowledged() {},
      workingUntil: (outcome: Promise<unknown>) => void (done = outcome),
    } as never);
    return done;
  };
  return { ...fake, mention, sessions: new Sessions(storage as never) };
}

/** Adds `messages` to a thread for the length of `run`. */
async function withMessages(name: keyof typeof ROOTS, messages: Message[], run: () => Promise<unknown>) {
  THREADS[name]!.push(...messages);
  try {
    await run();
  } finally {
    THREADS[name]!.splice(THREADS[name]!.length - messages.length);
  }
}

const reply = (n: number, content: string, author = "Ann"): Message => ({ id: n.toString(16).padStart(64, "0"), author, content });
const genieOneAnswer = (conversationId: string, text = "ok") => ({ conversationId, responseId: "r", status: "completed" as const, text, markdown: text, steps: [], results: [], sql: [] });

afterEach(() => vi.restoreAllMocks());

describe("a Genie One agent in two threads", () => {
  const config = { kind: "genie-one" };

  it("shows each new conversation its own thread, then only what's new, in the same Genie One conversation", async () => {
    const { mention, prompts, replies, reads, sessions } = setup();
    const asked: { question: string; conversationId?: string }[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question, options = {}) => {
      asked.push({ question, ...(options.conversationId && { conversationId: options.conversationId }) });
      const conversationId = options.conversationId ?? `g1-${asked.length}`;
      options.onStarted?.({ conversationId, responseId: "r" });
      return genieOneAnswer(conversationId, `answer ${asked.length}`);
    });
    await mention(config, "t501", `nostr:npub1${"q".repeat(58)} ${HANDOFF}`);
    await mention(config, "t502", `nostr:npub1${"q".repeat(58)} ${HANDOFF}`);

    // Each thread's question carries its own task, and not the other's; the request comes last.
    expect(asked[0]?.question).toContain("The thread's first message:\n📌 **Task 501: Size the Lakebase POC**");
    expect(asked[0]?.question).not.toContain("Task 502");
    expect(asked[1]?.question).toContain("The thread's first message:\n📌 **Task 502: Draft the Unity Catalog migration note**");
    expect(asked[1]?.question).not.toContain("Task 501");
    expect(asked[0]?.question.endsWith(HANDOFF)).toBe(true);
    expect(asked[0]?.question).not.toContain("signals_account");
    expect(asked.map((a) => a.conversationId)).toEqual([undefined, undefined]);
    // (The root was in the kit's messages: nothing to read.)
    expect(reads).toEqual([]);
    expect(prompts).toEqual([{ root: "t501" }, { root: "t502" }]);
    expect(replies.map((r) => r.root)).toEqual(["t501", "t502"]);
    expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "g1-1", genieOneCursor: "1" });
    expect(sessions.get("agent-1", "chan/t502")).toMatchObject({ genieOneConversationId: "g1-2", genieOneCursor: "1" });

    // A later mention in the first thread: Genie One's own conversation, shown only what came after its last answer.
    await withMessages("t501", [reply(2, "the load peaks at 9am.")], () => mention(config, "t501", "And at the 9am peak?"));
    expect(prompts[2]).toEqual({ root: "t501", cursor: "1" });
    expect(asked[2]?.conversationId).toBe("g1-1");
    expect(asked[2]?.question).toContain("New in the thread since your last answer:\nAnn: the load peaks at 9am.");
    expect(asked[2]?.question).not.toContain("Task 501: Size");
    expect(asked[2]?.question.endsWith("And at the 9am peak?")).toBe(true);
    expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "g1-1", genieOneCursor: "2" });
  });

  it("reads the root with Buzz's read tool when the kit's latest 12 left it out", async () => {
    const { mention, reads } = setup();
    const asked: string[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question) => (asked.push(question), genieOneAnswer("g1")));
    const twelve = Array.from({ length: 12 }, (_, n) => reply(n + 2, `Routine progress ${n}`));
    await withMessages("t501", twelve, () => mention(config, "t501", HANDOFF));
    expect(reads).toEqual([ROOTS.t501]);
    expect(asked[0]).toContain("The thread's first message:\n📌 **Task 501: Size the Lakebase POC**\nAcme asked how many CUs their 40 GB OLTP load needs.");
    expect(asked[0]).toContain("Ann: Routine progress 11");
    expect(asked[0]?.endsWith(HANDOFF)).toBe(true);
  });

  it("keeps the newest decision in a resumed turn whose updates run long", async () => {
    const { mention, sessions } = setup();
    await sessions.set("agent-1", "chan/t501", { messages: [], genieOneConversationId: "g1", genieOneCursor: "1", updatedAt: 0 });
    const asked: string[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question) => (asked.push(question), genieOneAnswer("g1")));
    const updates = [0, 1, 2, 3].map((n) => reply(n + 2, String(n).repeat(3500)));
    await withMessages("t501", [...updates, reply(6, "Final agreed estimate: 42 units")], () => mention(config, "t501", "So how many?"));
    expect(asked[0]).toContain("Ann: Final agreed estimate: 42 units");
    expect(asked[0]).toContain("2 older ones left out");
    expect(asked[0]).not.toContain("Task 501: Size");
    // What it was shown ends with the newest message, so the cursor moves to the end.
    expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "g1", genieOneCursor: "6" });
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
      return genieOneAnswer("old");
    });
    await mention(config, "t501", HANDOFF);
    expect(prompts).toEqual([{ root: "t501" }]);
    expect(asked[0]).toMatchObject({ conversationId: "old" });
    expect(asked[0]?.question).toContain("Task 501: Size the Lakebase POC");
    expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "old", genieOneCursor: "1" });
  });
});

describe("a Genie space agent", () => {
  const config = { kind: "custom", custom: { kind: "genie", target: "space-1", label: "Acme Genie" } };
  const answered = (conversationId: string) => ({ message: { conversation_id: conversationId, status: "COMPLETED" }, text: "ok", suggestions: [] }) as never;

  it("is shown its thread on a new conversation (root read when left out), then only what's new", async () => {
    const { mention, prompts, reads, sessions } = setup();
    const asked: { space: string; question: string; conversationId?: string }[] = [];
    vi.spyOn(Genie.prototype, "answer").mockImplementation(async (space, question, options = {}) => {
      asked.push({ space, question, ...(options.conversationId && { conversationId: options.conversationId }) });
      options.onUpdate?.({ conversation_id: "gs-1", status: "COMPLETED" } as never);
      return answered("gs-1");
    });
    const twelve = Array.from({ length: 12 }, (_, n) => reply(n + 2, `Routine progress ${n}`));
    await withMessages("t502", twelve, async () => {
      await mention(config, "t502", HANDOFF);
      expect(reads).toEqual([ROOTS.t502]);
      expect(asked[0]).toMatchObject({ space: "space-1" });
      expect(asked[0]?.question).toContain("The thread's first message:\n📌 **Task 502: Draft the Unity Catalog migration note**");
      expect(asked[0]?.question.endsWith(HANDOFF)).toBe(true);
      expect(sessions.get("agent-1", "chan/t502")).toMatchObject({ genieConversationId: "gs-1", genieCursor: "13" });
      await withMessages("t502", [reply(20, "Start with the sales tables.")], () => mention(config, "t502", "Which tables first?"));
    });
    expect(prompts.at(-1)).toEqual({ root: "t502", cursor: "13" });
    expect(asked[1]).toMatchObject({ conversationId: "gs-1" });
    expect(asked[1]?.question).toContain("New in the thread since your last answer:\nAnn: Start with the sales tables.");
    expect(asked[1]?.question).not.toContain("Task 502: Draft");
    expect(asked[1]?.question.endsWith("Which tables first?")).toBe(true);
    expect(sessions.get("agent-1", "chan/t502")).toMatchObject({ genieCursor: "14" });
  });

  it("gives back the prompt's notes when the space never took the question", async () => {
    const { mention, restoredCount } = setup();
    vi.spyOn(Genie.prototype, "answer").mockRejectedValue(new Error("space not found"));
    await mention(config, "t502", HANDOFF);
    expect(restoredCount()).toBe(1);
  });
});

// Poker's review of 9905ddc: a failed root read must not leave the Genie conversation without its task for good.
describe("a root read that fails", () => {
  const twelve = () => Array.from({ length: 12 }, (_, n) => reply(n + 2, `Routine progress ${n}`));
  const space = { kind: "custom", custom: { kind: "genie", target: "space-1", label: "Acme Genie" } };

  it("stays pending for Genie One until a later turn reads it, then isn't read again", async () => {
    const { mention, reads, failing, sessions } = setup();
    const asked: string[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question) => (asked.push(question), genieOneAnswer("g1")));
    failing.reads = 1;
    await withMessages("t501", twelve(), async () => {
      await mention({ kind: "genie-one" }, "t501", HANDOFF);
      expect(asked[0]).toContain("couldn't be read this time");
      expect(asked[0]).not.toContain("Task 501: Size");
      expect(sessions.get("agent-1", "chan/t501")).toMatchObject({ genieOneConversationId: "g1", genieOneCursor: "13", genieOneRootPending: true });
      await mention({ kind: "genie-one" }, "t501", "What is the assignment?");
      expect(asked[1]).toContain("The thread's first message, which you weren't shown before:\n📌 **Task 501: Size the Lakebase POC**");
      expect(sessions.get("agent-1", "chan/t501").genieOneRootPending).toBeUndefined();
      await mention({ kind: "genie-one" }, "t501", "And the peak?");
    });
    expect(reads).toEqual([ROOTS.t501, ROOTS.t501]);
    expect(asked[2]).not.toContain("Task 501: Size");
  });

  it("stays pending across failures, and for a Genie space too", async () => {
    const { mention, reads, failing, sessions } = setup();
    const asked: string[] = [];
    vi.spyOn(Genie.prototype, "answer").mockImplementation(async (_space, question) => (asked.push(question), { message: { conversation_id: "gs-1", status: "COMPLETED" }, text: "ok", suggestions: [] }) as never);
    failing.reads = 2;
    await withMessages("t502", twelve(), async () => {
      await mention(space, "t502", HANDOFF);
      await mention(space, "t502", "What is the assignment?");
      expect(sessions.get("agent-1", "chan/t502")).toMatchObject({ genieConversationId: "gs-1", genieRootPending: true });
      await mention(space, "t502", "And now?");
    });
    expect(reads).toHaveLength(3);
    expect(asked.slice(0, 2).every((q) => q.includes("couldn't be read this time"))).toBe(true);
    expect(asked[2]).toContain("Task 502: Draft the Unity Catalog migration note");
    expect(sessions.get("agent-1", "chan/t502")).toMatchObject({ genieCursor: "13" });
    expect(sessions.get("agent-1", "chan/t502").genieRootPending).toBeUndefined();
  });

  it("isn't pending when Genie never took the question: the next turn starts over and reads it", async () => {
    const { mention, reads, failing, sessions } = setup();
    let fail = true;
    const asked: string[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question) => {
      if (fail) throw new Error("Genie One is unavailable");
      asked.push(question);
      return genieOneAnswer("g1");
    });
    failing.reads = 1;
    await withMessages("t501", twelve(), async () => {
      await mention({ kind: "genie-one" }, "t501", HANDOFF);
      expect(sessions.get("agent-1", "chan/t501").genieOneRootPending).toBeUndefined();
      fail = false;
      await mention({ kind: "genie-one" }, "t501", HANDOFF);
    });
    expect(reads).toHaveLength(2);
    expect(asked[0]).toContain("The thread's first message:\n📌 **Task 501: Size the Lakebase POC**");
  });

  it("isn't read, or pending, when the mention is the root itself", async () => {
    const { mention, reads, sessions } = setup();
    const asked: string[] = [];
    vi.spyOn(GenieOne.prototype, "ask").mockImplementation(async (question) => (asked.push(question), genieOneAnswer("g1")));
    // (Twelve replies, so the root isn't among the kit's messages.)
    await withMessages("t501", twelve(), () => mention({ kind: "genie-one" }, "t501", "How many CUs?", ROOTS.t501));
    expect(reads).toEqual([]);
    expect(asked[0]).not.toContain("couldn't be read");
    expect(sessions.get("agent-1", "chan/t501").genieOneRootPending).toBeUndefined();
  });
});
