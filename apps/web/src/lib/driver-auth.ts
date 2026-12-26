import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import type { PoolClient } from "pg";
import { z } from "zod";
import { db, queryOne } from "./db";

export const displayNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(24)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u, "Letters, numbers, and . _ ' - only");

export const pinSchema = z.string().regex(/^\d{4}$/, "PIN must be 4 digits");

/** Wrong PINs for one name from one address before that address is locked out
 * of the name. The rig's locked message says five. */
const MAX_FAILS = 5;
/** Wrong PINs for one name from every address together before the name is locked
 * everywhere. The count starts again after 15 minutes without a counted try.
 * One address alone never reaches it: five tries lock that address for the same
 * 15 minutes. It limits PINs tried from many addresses. */
const MAX_FAILS_PER_NAME = 20;

export async function hashPin(pin: string): Promise<string> {
  return bcrypt.hash(pin, 10);
}

export async function verifyPin(pin: string, pinHash: string): Promise<boolean> {
  return bcrypt.compare(pin, pinHash);
}

/**
 * Counts one PIN try for a driver, before the PIN is compared. Returns null when
 * the PIN may be compared, or the ISO time the name is locked until when it may
 * not. A right PIN then removes the counts with `clearPinAttempts`.
 *
 * The check and the count are one statement, and each `on conflict` waits for
 * the row and judges its latest version, so tries that overlap are admitted one
 * at a time and never past a limit. The try that reaches a limit is admitted and
 * starts the 15 minutes. The address is judged first and the name's row is
 * written only for a try the address was allowed: refused tries add nothing to
 * the name's count, or one address could still lock the name for everybody.
 */
export async function countPinAttempt(
  driverId: string,
  address: string,
): Promise<string | null> {
  const addressHash = createHash("sha256").update(address).digest("hex");
  const admitted = await queryOne(
    `with from_address as (
       insert into pin_attempts_by_address as a (driver_id, address_hash, fail_count, updated_at)
       select $1::uuid, $2, 1, now()
       where not exists (
         select 1 from pin_attempts where driver_id = $1 and locked_until > now()
       )
       on conflict (driver_id, address_hash) do update set
         fail_count = case when a.fail_count + 1 >= $3 then 0 else a.fail_count + 1 end,
         locked_until = case when a.fail_count + 1 >= $3 then now() + interval '15 minutes' end,
         updated_at = now()
       where a.locked_until is null or a.locked_until <= now()
       returning a.driver_id
     )
     insert into pin_attempts as n (driver_id, fail_count, updated_at)
     select driver_id, 1, now() from from_address
     on conflict (driver_id) do update set
       fail_count = case
         when n.updated_at <= now() - interval '15 minutes' then 1
         when n.fail_count + 1 >= $4 then 0
         else n.fail_count + 1
       end,
       locked_until = case
         when n.updated_at > now() - interval '15 minutes' and n.fail_count + 1 >= $4
         then now() + interval '15 minutes'
       end,
       updated_at = now()
     where n.locked_until is null or n.locked_until <= now()
     returning n.driver_id`,
    [driverId, addressHash, MAX_FAILS, MAX_FAILS_PER_NAME],
  );
  if (admitted) return null;

  const lock = await queryOne<{ locked_until: Date | null }>(
    `select greatest(
       (select locked_until from pin_attempts where driver_id = $1),
       (select locked_until from pin_attempts_by_address
        where driver_id = $1 and address_hash = $2)
     ) as locked_until`,
    [driverId, addressHash],
  );
  // Null only when the counts were cleared since the refusal: try again now.
  return (lock?.locked_until ?? new Date()).toISOString();
}

/**
 * Removes every count for a driver, the name's and each address's: after a right
 * PIN, and inside the staff reset's transaction (its client is `on`). Addresses
 * go first, the order `countPinAttempt` takes the rows in, so the two never wait
 * on each other. A transaction that also reads the driver row FOR UPDATE calls
 * this first: a counted try takes FOR KEY SHARE on that row last, for its foreign
 * key check, and the two locks conflict. A plain update of the PIN does not.
 */
export async function clearPinAttempts(
  driverId: string,
  on: Pick<PoolClient, "query"> = db(),
): Promise<void> {
  await on.query("delete from pin_attempts_by_address where driver_id = $1", [driverId]);
  await on.query("delete from pin_attempts where driver_id = $1", [driverId]);
}
