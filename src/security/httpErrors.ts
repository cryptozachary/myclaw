import type { Request, Response, NextFunction } from "express";

/**
 * Last-resort error handler for the HTTP app. Without it Express answers a
 * request it cannot parse (malformed JSON, a body over the size limit) or any
 * uncaught route error with an HTML page that includes a stack trace in
 * development. Every error here becomes a short JSON reply with no internals.
 *
 * Register it after all routes.
 */
export function jsonErrorHandler(err: any, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);

  // body-parser marks its own failures with a `type`.
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ ok: false, error: "The request body is too large." });
  }

  const claimed = Number(err?.status ?? err?.statusCode);
  if (Number.isInteger(claimed) && claimed >= 400 && claimed < 500) {
    return res.status(claimed).json({ ok: false, error: "The request could not be read." });
  }

  console.error("[http] unhandled error:", err?.stack ?? err?.message ?? err);
  return res.status(500).json({ ok: false, error: "Something went wrong on the server. The Wardyn server log has the details." });
}
