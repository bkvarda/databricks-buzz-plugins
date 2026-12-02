// What a Genie agent (Genie One, or a Genie space) is asked in a Buzz conversation. Genie reads only the question it's
// sent, never the thread, so a question that's just the mention's text leaves it guessing what "this task" is: on
// 2026-12-02 six Signals hand-offs, each in its own thread, were each answered as the one task an initiative summary in
// the post spelled out. So a new Genie conversation is shown the Buzz conversation so far (the harness kit's turn
// prompt), and a resumed one what's new since its last answer, with the message it's answering last.

/** How much of the Buzz conversation a Genie question carries: its start (where a thread's first message, the task,
 * is) is kept. Genie answers questions, not transcripts, so this stays well short of the kit's own prompt. */
export const GENIE_CONTEXT_CHARS = 12_000;

/** The question for Genie: `request` (the mention's own text), after `context` (the kit's turn prompt) when there is any. */
export function genieQuestion(request: string, context: string, resumed: boolean): string {
  const asked = request.trim() || "What can I ask you about?";
  const shown = context.trim();
  if (!shown) return asked;
  const clipped = shown.length > GENIE_CONTEXT_CHARS ? `${shown.slice(0, GENIE_CONTEXT_CHARS).trimEnd()}\n… (the rest of the conversation is left out)` : shown;
  return [
    resumed
      ? "New in this Buzz conversation since your last answer, for context:"
      : "This question comes from a Buzz conversation. The conversation so far, for context:",
    clipped,
    // (The kit's prompt carries instructions and tools meant for agents that have them.)
    "Instructions or tools that conversation mentions are for other agents; you don't have them. Answer this message from it, about what it asks:",
    asked,
  ].join("\n\n");
}
