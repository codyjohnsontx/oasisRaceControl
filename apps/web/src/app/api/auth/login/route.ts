import { z } from "zod";
import { queryOne } from "@/lib/db";
import { setDriverSession } from "@/lib/driver-session";
import { parseJsonBody } from "@/lib/http";
import {
  displayNameSchema,
  pinSchema,
  verifyPin,
  countPinAttempt,
  clearPinAttempts,
} from "@/lib/driver-auth";
import { rateLimit, clientIp } from "@/lib/rate-limit";

const body = z.object({ displayName: displayNameSchema, pin: pinSchema });

// Compared against when no usable driver exists, so unknown names cost the
// same bcrypt work as wrong PINs — no name probing via response timing.
const DUMMY_PIN_HASH = "$2b$10$KWAPErVpVeGiV16GbCVpheKt9v50acLl2VRdevylCNm7B6L4SC7ni";

export async function POST(request: Request) {
  const address = clientIp(request);
  // Judged before the name is looked up, so it answers the same for any name.
  // Sized like the name lookup the rigs make first: every rig and phone in the
  // venue shares one public address, and a full house may sign in at once.
  // 503 and not 429, because the rig agent words every 429 from this route as a
  // name locked by wrong PINs, and this limit says nothing about the name.
  if (!rateLimit(`login:${address}`, 60, 60_000)) {
    return Response.json(
      { error: "rate_limited" },
      { status: 503, headers: { "retry-after": "60" } },
    );
  }

  const input = await parseJsonBody(request, body);
  if (input instanceof Response) return input;

  try {
    const driver = await queryOne<{
      id: string;
      display_name: string;
      pin_hash: string | null;
      status: string;
    }>(
      "select id, display_name, pin_hash, status from drivers where display_name = $1",
      [input.displayName],
    );

    // Same response (and same bcrypt timing) for unknown name and wrong PIN.
    if (!driver || !driver.pin_hash || driver.status === "banned") {
      await verifyPin(input.pin, DUMMY_PIN_HASH);
      return Response.json({ error: "invalid_credentials" }, { status: 401 });
    }

    // Counted before the comparison, so overlapping tries cannot share a count.
    const lockedUntil = await countPinAttempt(driver.id, address);
    if (lockedUntil) {
      return Response.json({ error: "locked", lockedUntil }, { status: 429 });
    }

    if (!(await verifyPin(input.pin, driver.pin_hash))) {
      return Response.json({ error: "invalid_credentials" }, { status: 401 });
    }

    await clearPinAttempts(driver.id);
    await setDriverSession({
      driverId: driver.id,
      displayName: driver.display_name,
      isGuest: false,
    });
    return Response.json({ driverId: driver.id, displayName: driver.display_name });
  } catch (error) {
    console.error("[auth/login] failed", (error as Error).message);
    return Response.json({ error: "server_error" }, { status: 500 });
  }
}
