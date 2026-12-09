import jwt from "jsonwebtoken";
import { env } from "../config/env";

export interface JwtPayload {
  sub: string; // user id — "sub" (subject) is the JWT-standard claim name for it
  roles: string[];
  // false = the account hasn't verified its phone (requireAuth blocks it). A
  // token with no claim predates phone verification and counts as verified.
  phoneVerified?: boolean;
  // Expiry, in seconds since the epoch. Set by jsonwebtoken when signing, so it is present
  // on every verified token; it is not part of what callers pass to signToken.
  exp?: number;
}

export function signToken(payload: Omit<JwtPayload, "exp">): string {
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"] });
}

export function verifyToken(token: string): JwtPayload {
  return jwt.verify(token, env.JWT_SECRET) as JwtPayload;
}
