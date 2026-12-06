import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { HttpError } from "./errors.ts";

export type Role = "candidate" | "board" | "hub" | "department" | "reviewer" | "service";

export interface AuthUser {
  sub: string;
  role: Role;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error("JWT_SECRET is not set");
  return s;
}

export function signToken(sub: string, role: Role, expiresIn: jwt.SignOptions["expiresIn"] = "12h"): string {
  return jwt.sign({ role }, secret(), { algorithm: "HS256", subject: sub, expiresIn });
}

export function verifyToken(token: string): AuthUser {
  const payload = jwt.verify(token, secret(), { algorithms: ["HS256"] });
  if (typeof payload === "string" || !payload.sub || typeof payload.role !== "string") {
    throw new Error("malformed token");
  }
  return { sub: payload.sub, role: payload.role as Role };
}

/** Express middleware: require a valid Bearer token with one of `roles` (any role if none given). */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const header = req.get("authorization") ?? "";
    const [scheme, token] = header.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) {
      return next(new HttpError(401, "UNAUTHENTICATED", "missing bearer token"));
    }
    let user: AuthUser;
    try {
      user = verifyToken(token);
    } catch {
      return next(new HttpError(401, "UNAUTHENTICATED", "invalid or expired token"));
    }
    if (roles.length > 0 && !roles.includes(user.role)) {
      return next(new HttpError(403, "FORBIDDEN", `requires role ${roles.join("|")}`));
    }
    req.user = user;
    next();
  };
}

/**
 * Candidates may only read their own data. Returns false for another candidate's
 * id; callers then respond 404 (not 403) so ids cannot be probed.
 */
export function canRead(user: AuthUser | undefined, candidateId: string): boolean {
  if (!user) return false;
  return user.role !== "candidate" || user.sub === candidateId;
}

/** Throws 404 NOT_FOUND unless `user` may read `candidateId`. */
export function assertCanRead(user: AuthUser | undefined, candidateId: string): void {
  if (!canRead(user, candidateId)) throw new HttpError(404, "NOT_FOUND", "not found");
}
