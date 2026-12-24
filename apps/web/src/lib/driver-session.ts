import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { queryOne } from "./db";

const COOKIE_NAME = "oasis_driver";
const MAX_AGE_SECONDS = 180 * 24 * 60 * 60; // stay signed in ~6 months

export type DriverSession = {
  driverId: string;
  displayName: string;
  isGuest: boolean;
};

function secret(): Uint8Array {
  const value = process.env.SESSION_SECRET;
  if (!value) throw new Error("Missing environment variable SESSION_SECRET");
  return new TextEncoder().encode(value);
}

export async function setDriverSession(session: DriverSession): Promise<void> {
  const jwt = await new SignJWT({
    name: session.displayName,
    guest: session.isGuest,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(session.driverId)
    .setAudience("driver")
    .setIssuedAt()
    .setExpirationTime(`${MAX_AGE_SECONDS}s`)
    .sign(secret());

  const store = await cookies();
  store.set(COOKIE_NAME, jwt, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: MAX_AGE_SECONDS,
    path: "/",
  });
}

/**
 * Whether staff have reset this driver's PIN since the session was issued. The
 * cookie is a signed token nothing stores, so the reset's own audit_log row
 * (written in the transaction that changes the PIN, see
 * app/api/staff/reset-pin/route.ts) is what ends it. That covers a cookie
 * issued before this check existed too.
 *
 * `iat` is in whole seconds, rounded down, so a reset ends only the sessions
 * issued before the second it happened in - otherwise the sign-in that follows
 * it straight away could be ended by the reset that made it possible.
 */
async function endedByPinReset(driverId: string, issuedAt: number): Promise<boolean> {
  const row = await queryOne<{ ended: boolean }>(
    `select exists(
       select 1 from audit_log
       where action = 'reset_pin' and target_type = 'driver' and target_id = $1
         and created_at >= to_timestamp($2)
     ) as ended`,
    [driverId, issuedAt + 1],
  );
  return row?.ended === true;
}

/** The signed-in driver, or null. Throws when the database cannot say whether
 * the session has been ended: "not signed in" would be the wrong answer. */
export async function getDriverSession(): Promise<DriverSession | null> {
  const store = await cookies();
  const token = store.get(COOKIE_NAME)?.value;
  if (!token) return null;
  let session: DriverSession;
  let issuedAt: number;
  try {
    // Audience pins this to the driver plane — staff JWTs share the secret
    // but carry aud "staff" and must never verify as a driver session.
    const { payload } = await jwtVerify(token, secret(), {
      algorithms: ["HS256"],
      audience: "driver",
    });
    if (!payload.sub || payload.iat === undefined) return null;
    issuedAt = payload.iat;
    session = {
      driverId: payload.sub,
      displayName: String(payload.name ?? ""),
      isGuest: Boolean(payload.guest),
    };
  } catch {
    return null;
  }
  return (await endedByPinReset(session.driverId, issuedAt)) ? null : session;
}

export async function clearDriverSession(): Promise<void> {
  const store = await cookies();
  store.delete(COOKIE_NAME);
}
