/**
 * How long Wardyn waits for one reply from OpenAI or Anthropic before giving
 * up, in milliseconds. Set LLM_TIMEOUT_SECONDS to change it; the default is
 * five minutes, long enough for a slow answer with extended thinking. Without
 * a limit, a provider that accepts the request and then never answers would
 * leave the chat waiting for ever.
 */
export const DEFAULT_LLM_TIMEOUT_SECONDS = 300;

export function llmTimeoutMs(): number {
  const seconds = Number(process.env.LLM_TIMEOUT_SECONDS);
  const use = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_LLM_TIMEOUT_SECONDS;
  return Math.round(use * 1000);
}

/** Plain words for a reply that did not arrive in time; other errors pass through. */
export function explainTimeout(err: any, providerLabel: string): any {
  const timedOut = err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT" || /timeout of \d+ms exceeded/i.test(String(err?.message ?? ""));
  if (!timedOut) return err;
  const seconds = Math.round(llmTimeoutMs() / 1000);
  const wrapped: any = new Error(`${providerLabel} did not answer within ${seconds} seconds. Try again, or raise LLM_TIMEOUT_SECONDS.`);
  wrapped.code = err?.code;
  wrapped.timedOut = true;
  return wrapped;
}
