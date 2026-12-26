import { createHmac } from "node:crypto";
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

/**
 * Which PIN a session was issued under, as a keyed hash of the driver's stored
 * pin_hash (null for a guest). Every PIN saved is hashed with a fresh salt, so
 * the mark changes with each one, the same four digits set again included.
 */
function pinMark(pinHash: string | null): string {
  return createHmac("sha256", secret()).update(pinHash ?? "").digest("base64url");
}

/** `pinHash` is the hash this sign-in was judged against (null for a guest),
 * not a fresh read of the row: a PIN reset that lands in between must leave
 * the session it hands out already ended. */
export async function setDriverSession(
  session: DriverSession,
  pinHash: string | null,
): Promise<void> {
  const jwt = await new SignJWT({
    name: session.displayName,
    guest: session.isGuest,
    pin: pinMark(pinHash),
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
 * The signed-in driver, or null. A session lasts only as long as the PIN it was
 * issued under, so the statement that saves a staff PIN reset is also what ends
 * the driver's sign-ins, on every phone at once. It ends no ride: a stint is a
 * rig_assignments row and the rig reports under its own token.
 *
 * Throws when the database cannot be asked, because "not signed in" would be
 * the wrong answer; callers inside a route keep it in their try block.
 */
export async function getDriverSession(): Promise<DriverSession | null> {
  const store = await cookies();
  const token = store.get(COOKIE_NAME)?.value;
  if (!token) return null;
  let session: DriverSession;
  let mark: unknown;
  let issuedAt: number;
  try {
    // Audience pins this to the driver plane — staff JWTs share the secret
    // but carry aud "staff" and must never verify as a driver session.
    const { payload } = await jwtVerify(token, secret(), {
      algorithms: ["HS256"],
      audience: "driver",
    });
    if (!payload.sub) return null;
    mark = payload.pin;
    issuedAt = payload.iat ?? 0;
    session = {
      driverId: payload.sub,
      displayName: String(payload.name ?? ""),
      isGuest: Boolean(payload.guest),
    };
  } catch {
    return null;
  }

  const current =
    mark === undefined
      ? !(await pinResetSince(session.driverId, issuedAt))
      : await isCurrentPin(session.driverId, mark);
  return current ? session : null;
}

async function isCurrentPin(driverId: string, mark: unknown): Promise<boolean> {
  const row = await queryOne<{ pin_hash: string | null }>(
    "select pin_hash from drivers where id = $1",
    [driverId],
  );
  return row !== null && pinMark(row.pin_hash) === mark;
}

/**
 * For a cookie issued before sessions carried a pin mark. Refusing them all
 * would sign every driver out on the deploy, and a guest has no PIN to come
 * back with, so these end when the reset's audit_log row is newer than they
 * are. The minute's margin covers `iat` being whole seconds from another clock
 * than created_at; it can only ask someone to sign in once more. The last such
 * cookie expires MAX_AGE_SECONDS after the deploy, and this can go then.
 */
async function pinResetSince(driverId: string, issuedAt: number): Promise<boolean> {
  const row = await queryOne<{ reset: boolean }>(
    `select exists (
       select 1 from audit_log
       where action = 'reset_pin' and target_type = 'driver' and target_id = $1
         and created_at > to_timestamp($2) - interval '1 minute'
     ) as reset`,
    [driverId, issuedAt],
  );
  return row?.reset !== false;
}

export async function clearDriverSession(): Promise<void> {
  const store = await cookies();
  store.delete(COOKIE_NAME);
}
