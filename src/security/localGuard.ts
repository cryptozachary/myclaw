import type { RequestHandler } from "express";

/**
 * Host check: answer only requests addressed to this computer (localhost,
 * 127.0.0.1, [::1]), the configured HOST, or names listed in ALLOWED_HOSTS.
 * This defeats DNS rebinding, where a web page re-points its own domain at
 * 127.0.0.1 and then calls the API as a "same-origin" page.
 */
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function hostName(hostHeader: string | undefined): string {
  const h = String(hostHeader || "").trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0];
}

function buildAllowedHosts(): Set<string> {
  const hosts = new Set(LOCAL_HOSTS);
  const bind = (process.env.HOST || "").trim().toLowerCase();
  if (bind && bind !== "0.0.0.0" && bind !== "::") hosts.add(hostName(bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind));
  for (const h of (process.env.ALLOWED_HOSTS || "").split(",")) {
    const name = hostName(h);
    if (name) hosts.add(name);
  }
  return hosts;
}

let allowed: Set<string> | null = null;

export function isHostAllowed(hostHeader: string | undefined): boolean {
  if (!allowed) allowed = buildAllowedHosts();
  return allowed.has(hostName(hostHeader));
}

export function hostGuard(): RequestHandler {
  return (req, res, next) => {
    if (isHostAllowed(req.headers.host)) return next();
    res.status(403).json({ error: "Host not allowed. Add it to ALLOWED_HOSTS to serve Wardyn under that name." });
  };
}
