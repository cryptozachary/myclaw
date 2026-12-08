import path from "path";
import type { RequestHandler } from "express";

/**
 * The only files under /ui that are served before sign-in: what the sign-in
 * page itself needs to draw. Everything else under /ui stays behind the gate.
 * tests/integration.test.ts checks that public/login.html asks for nothing else.
 */
export const LOGIN_ASSET_PATHS: readonly string[] = [
  "/styles.css",
  "/assets/logo-full.png",
  "/assets/favicon.png",
];

/**
 * Mount on /ui ahead of the sign-in gate. Matches the request path exactly
 * against the list above, so no other file can be reached this way.
 */
export function loginAssets(publicDir: string): RequestHandler {
  const root = path.resolve(publicDir);
  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (!LOGIN_ASSET_PATHS.includes(req.path)) return next();
    res.sendFile(path.join(root, req.path), (err) => {
      if (err && !res.headersSent) next();
    });
  };
}
