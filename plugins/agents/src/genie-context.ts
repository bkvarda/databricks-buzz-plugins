// What a Genie agent (Genie One, or a Genie space) is asked in a Buzz conversation. Genie reads only the question it's
// sent, never the thread, so a question that's just the mention's text leaves it guessing what "this task" is: on
// 2026-12-02 six Signals hand-offs, each in its own thread, were each answered as the one task an initiative summary in
// the post spelled out. So Genie is asked with the thread's first message (on a new Genie conversation), the messages
// the harness kit's turn prompt carries (all a new conversation hasn't seen, or what's new since a resumed one's last
// answer), newest kept, and last the message it's answering. The kit's routing lines and plugins' notes, written for
// agents with Buzz's tools, are left out.
import type { McpHandler } from "@buzz/author";

/** How much of the thread's first message a new Genie conversation is shown (the kit caps a message at 4,000). */
export const ROOT_CHARS = 4_000;
/** How much of the other messages a Genie question carries, newest kept. The request itself is on top of this. */
export const CONTEXT_CHARS = 8_000;

export type ContextMessage = Readonly<{ id: string; author: string; content: string }>;
export type TurnContext = Readonly<{
  /** The thread's root, when the conversation is a thread. */
  root?: string;
  messages: readonly ContextMessage[];
  /** The kit left out older messages (it carries the latest 12 at most). */
  truncated: boolean;
}>;

/** The messages and thread root in the kit's turn prompt: its `<thread-context>` (or `<conversation-context>`) record
 * and its `<context>` section's "Thread root:" line. */
export function turnContext(prompt: string): TurnContext {
  const root = /^Thread root: ([0-9a-f]{64})$/m.exec(/<context>\n([\s\S]*?)\n<\/context>/.exec(prompt)?.[1] ?? "")?.[1];
  const record = /<(thread|conversation)-context>\n([\s\S]*?)\n<\/\1-context>/.exec(prompt)?.[2];
  let parsed: { truncated?: unknown; messages?: unknown } = {};
  try {
    parsed = record ? (JSON.parse(record) as typeof parsed) : {};
  } catch {
    // An unreadable record shows nothing of the conversation.
  }
  const messages = (Array.isArray(parsed.messages) ? parsed.messages : []).flatMap((message: Record<string, unknown>) =>
    typeof message?.id === "string" && typeof message.content === "string"
      ? [{ id: message.id, author: String(message.display_name ?? message.username ?? (typeof message.pubkey === "string" ? message.pubkey.slice(0, 8) : "someone")), content: message.content }]
      : [],
  );
  return { ...(root && { root }), messages, truncated: parsed.truncated === true };
}

/** The thread's first message, as Buzz's `read` tool gives it (`<id> from <pubkey> "<name>" … at <time>: <content>`,
 * one message after another), or undefined when it can't be read. */
export async function readRoot(handler: McpHandler, root: string): Promise<string | undefined> {
  try {
    const response = (await handler({ jsonrpc: "2.0", id: `genie-root-${root.slice(0, 8)}`, method: "tools/call", params: { name: "read", arguments: { thread: root, limit: 1 } } })) as {
      result?: { content?: { type: string; text?: string }[]; isError?: boolean };
    };
    if (!response?.result || response.result.isError) return undefined;
    return rootContent((response.result.content ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n"), root);
  } catch {
    return undefined;
  }
}

/** The root's content in a `read` result: from its own line to the next message's, or the result's last line. */
export function rootContent(text: string, root: string): string | undefined {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${root} from `));
  if (start < 0) return undefined;
  const head = / at \d{4}-\d\d-\d\dT\d\d:\d\dZ: /.exec(lines[start]!);
  if (!head) return undefined;
  const body = [lines[start]!.slice(head.index + head[0].length)];
  for (const line of lines.slice(start + 1)) {
    if (/^[0-9a-f]{64} from /.test(line) || line.startsWith("Older replies remain") || line.startsWith("Newer replies remain")) break;
    body.push(line);
  }
  return body.join("\n").trim() || undefined;
}

const clip = (text: string, size: number) => (text.length > size ? `${text.slice(0, size).trimEnd()} …` : text);

/**
 * The question for Genie: the thread's first message when it's given, then the context's other messages, newest kept
 * within CONTEXT_CHARS (saying how many older ones are left out), then `request`, the mention's own text.
 */
export function genieQuestion(request: string, context: TurnContext, options: Readonly<{ resumed: boolean; root?: string; rootUnread?: boolean }>): string {
  const asked = request.trim() || "What can I ask you about?";
  // A resumed conversation was shown the root before, unless it's given again (it couldn't be read then).
  const rootText = options.root?.trim() || (options.resumed ? undefined : context.messages.find((message) => message.id === context.root)?.content.trim());
  const others = context.messages.filter((message) => message.id !== context.root);
  const kept: string[] = [];
  let room = CONTEXT_CHARS;
  for (const message of [...others].reverse()) {
    const line = `${message.author}: ${message.content.trim()}`;
    // The newest always goes in, clipped if it must be; older ones only while they fit.
    if (!kept.length) {
      const shown = clip(line, room);
      kept.unshift(shown);
      room -= shown.length;
      continue;
    }
    if (line.length > room) break;
    kept.unshift(line);
    room -= line.length;
  }
  const left = others.length - kept.length;
  const older = left > 0 || context.truncated;
  const parts = [`This question comes from a thread in Buzz${options.resumed ? ", where you answered before" : ""}.`];
  if (rootText) parts.push(`The thread's first message${options.resumed ? ", which you weren't shown before" : ""}:\n${clip(rootText, ROOT_CHARS)}`);
  else if (options.rootUnread) parts.push("The thread's first message, usually what it's about, couldn't be read this time; don't take it to be one of the messages below.");
  if (kept.length)
    parts.push(
      `${options.resumed ? "New in the thread since your last answer" : "Messages in the thread"}${older ? ` (the latest${left > 0 ? `; ${left} older one${left === 1 ? "" : "s"} left out` : ""}; earlier ones aren't shown)` : ""}:\n${kept.join("\n\n")}`,
    );
  if (parts.length === 1) return asked;
  parts.push(`Answer this message from it, about what it asks (tools or instructions it mentions are for other agents):\n${asked}`);
  return parts.join("\n\n");
}
