import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { query, queryOne } from "./db";

const COOKIE_NAME = "oasis_staff";
const MAX_AGE_SECONDS = 12 * 60 * 60; // staff sessions last a shift, not months

export type StaffUser = {
  userId: string;
  displayName: string;
  /** The venue this account works for; what it may touch is staff-venue.ts's rule. */
  venueId: string;
  /** Reaches past venueId as staff-venue.ts describes. Set by hand in the database, never by the app. */
  isNetworkAdmin: boolean;
};

function secret(): Uint8Array {
  const value = process.env.SESSION_SECRET;
  if (!value) throw new Error("Missing environment variable SESSION_SECRET");
  return new TextEncoder().encode(value);
}

export async function setStaffSession(
  user: Pick<StaffUser, "userId" | "displayName">,
): Promise<void> {
  const jwt = await new SignJWT({ name: user.displayName })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.userId)
    .setAudience("staff")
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

export async function clearStaffSession(): Promise<void> {
  const store = await cookies();
  store.delete(COOKIE_NAME);
}

/** The signed-in staff member, or null. The staff_users row is re-checked on
 * every call so a deleted staff account loses access immediately.
 *
 * The venue and the network admin flag come from that row too, and are not in
 * the cookie. So a session that names no venue is an ordinary one - a deploy
 * signs nobody out, mid-event or otherwise - and moving an account or
 * withdrawing the flag takes effect on its next request rather than when a
 * twelve-hour cookie expires. */
export async function getStaffUser(): Promise<StaffUser | null> {
  const store = await cookies();
  const token = store.get(COOKIE_NAME)?.value;
  if (!token) return null;

  let staffId: string;
  try {
    const { payload } = await jwtVerify(token, secret(), {
      algorithms: ["HS256"],
      audience: "staff",
    });
    if (!payload.sub) return null;
    staffId = payload.sub;
  } catch {
    return null;
  }

  const row = await queryOne<{
    id: string;
    display_name: string;
    venue_id: string;
    is_network_admin: boolean;
  }>(
    "select id, display_name, venue_id, is_network_admin from staff_users where id = $1",
    [staffId],
  );
  if (!row) return null;
  return {
    userId: row.id,
    displayName: row.display_name,
    venueId: row.venue_id,
    isNetworkAdmin: row.is_network_admin,
  };
}

export async function writeAudit(entry: {
  staffUserId: string;
  action: string;
  targetType: string;
  targetId: string;
  reason?: string;
  detail?: Record<string, unknown>;
}): Promise<void> {
  try {
    await query(
      `insert into audit_log (staff_user_id, action, target_type, target_id, reason, detail)
       values ($1, $2, $3, $4, $5, $6)`,
      [
        entry.staffUserId,
        entry.action,
        entry.targetType,
        entry.targetId,
        entry.reason ?? null,
        entry.detail ?? null,
      ],
    );
  } catch (error) {
    // The mutation already committed; losing the audit row must at least be
    // loud. Making mutation+audit transactional is a post-MVP migration.
    console.error("[audit] insert failed", { ...entry, error: (error as Error).message });
  }
}
