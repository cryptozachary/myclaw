/**
 * Guards around the text a model returns.
 *
 * A model can end a turn with no text at all: for example it reaches its
 * output limit while still thinking. Stored as it is, that empty assistant
 * turn is sent back to the provider on every later message, and providers
 * refuse a conversation that contains an empty turn, so the session would
 * stop working until it was cleared.
 */

export const EMPTY_REPLY_NOTICE =
  "The model returned an empty reply (it may have reached its output limit before writing an answer). Nothing was done. Please try again, or ask for a shorter answer.";

/** The text to show and store for a final reply: never empty. */
export function finalReplyText(text: string | null | undefined): string {
  return typeof text === "string" && text.trim() ? text : EMPTY_REPLY_NOTICE;
}

/**
 * The user/assistant turns of a stored session that can be replayed to a
 * provider. Assistant turns with no text (saved by an earlier version) are
 * left out so an old session that hit this problem works again.
 */
export function replayableTurns<T extends { role: string; content: unknown }>(messages: T[]): T[] {
  return messages.filter(m => {
    if (m.role !== "user" && m.role !== "assistant") return false;
    if (m.role === "assistant" && !(typeof m.content === "string" && m.content.trim())) return false;
    return true;
  });
}
