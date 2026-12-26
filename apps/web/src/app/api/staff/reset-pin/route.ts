import { z } from "zod";
import { withTransaction } from "@/lib/db";
import { getStaffUser } from "@/lib/staff";
import { pinSchema, hashPin, clearPinAttempts } from "@/lib/driver-auth";
import { refuseCrossOriginRequest } from "@/lib/http";

// The PIN arrives twice because staff type it on the racer's say-so, and a
// mistyped reset is the same lock-out it was meant to fix. Checked here as
// well as in the form so no caller can skip it.
const body = z
  .object({ driverId: z.uuid(), newPin: pinSchema, confirmPin: z.string() })
  .refine((input) => input.newPin === input.confirmPin, { path: ["confirmPin"] });

/** Thrown, not returned, so the transaction puts the PIN counts back. */
class DriverNotFound extends Error {}

/** Display-name-only identity means no self-service recovery - staff PIN
 * reset is the recovery path (discovery decision). The driver row keeps its id,
 * so every lap they have driven stays theirs. */
export async function POST(request: Request) {
  // This changes a credential, so the staff cookie alone is not enough proof
  // the staff page sent it - see refuseCrossOriginRequest.
  const refused = refuseCrossOriginRequest(request);
  if (refused) return refused;

  const staff = await getStaffUser();
  if (!staff) return Response.json({ error: "forbidden" }, { status: 403 });

  const raw = await request.json().catch(() => null);
  const parsed = body.safeParse(raw);
  if (!parsed.success) {
    const mismatch = parsed.error.issues.some((issue) => issue.path[0] === "confirmPin");
    return Response.json(
      { error: mismatch ? "pins_do_not_match" : "invalid_input" },
      { status: 400 },
    );
  }
  const input = parsed.data;

  try {
    const pinHash = await hashPin(input.newPin);
    const driver = await withTransaction(async (client) => {
      // A racer locked out by their own wrong guesses would otherwise stay
      // locked for up to 15 minutes after staff gave them a PIN that works.
      // A sign-in try takes the counts first, then FOR KEY SHARE on the driver
      // row for its foreign key check. Clearing the counts first keeps both in
      // one order. It matters when the reset reads the driver row FOR UPDATE, as
      // in https://github.com/codyjohnsontx/oasisRaceControl/pull/84: that
      // conflicts with FOR KEY SHARE, so the two would wait on each other. The
      // plain update below does not conflict.
      await clearPinAttempts(input.driverId, client);
      const updated = await client.query<{ id: string; display_name: string }>(
        `update drivers
         set pin_hash = $2, is_guest = false, updated_at = now()
         where id = $1
         returning id, display_name`,
        [input.driverId, pinHash],
      );
      const row = updated.rows[0];
      if (!row) throw new DriverNotFound();

      // Who and when come from the row itself (staff_user_id, created_at). The
      // PIN - new or old - is never written anywhere but as the bcrypt hash.
      await client.query(
        `insert into audit_log (staff_user_id, action, target_type, target_id, detail)
         values ($1, 'reset_pin', 'driver', $2, $3)`,
        [staff.userId, row.id, { displayName: row.display_name }],
      );
      return row;
    });

    return Response.json({ ok: true, displayName: driver.display_name });
  } catch (error) {
    if (error instanceof DriverNotFound) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    console.error("[staff/reset-pin] failed", (error as Error).message);
    return Response.json({ error: "server_error" }, { status: 500 });
  }
}
