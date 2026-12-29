import crypto from "node:crypto";
import type { Request } from "express";
import { ipKeyGenerator, type Options } from "express-rate-limit";

export const TOO_MANY_REQUESTS_MESSAGE = "Too many requests. Please try again later.";

const sessionKey = (req: Request) => {
  const authorization = req.header("authorization") || "";
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (token) return `token:${crypto.createHash("sha256").update(token).digest("hex")}`;

  const clientSessionId = req.header("x-client-session-id")?.trim() || "";
  if (/^[a-f\d-]{36}$/i.test(clientSessionId)) return `client-session:${clientSessionId.toLowerCase()}`;

  return ipKeyGenerator(req.ip || "127.0.0.1");
};

export const sessionRateLimitOptions = (options: Partial<Omit<Options, "keyGenerator" | "handler">>): Partial<Options> => ({
  ...options,
  keyGenerator: sessionKey,
  handler: (_req, res) => {
    res.status(429).json({ success: false, code: "TOO_MANY_REQUESTS", message: TOO_MANY_REQUESTS_MESSAGE });
  },
});
