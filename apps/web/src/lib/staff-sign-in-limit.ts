import { createHash } from "node:crypto";
import { query, queryOne } from "./db";

/**
 * How many staff sign-ins may be tried for an email before it has to wait. The
 * counts are rows in Postgres (db/migrations/0015_staff_sign_in_attempts.sql),
 * so every server shares them and a restart keeps them.
 *
 * An email is counted as typed, before any lookup and whether or not an account
 * uses it, so a refusal says nothing about which emails have accounts.
 */

/** Tries for one email from one address before that address waits 15 minutes
 * for it. The venue shares one address, and other staff emails are unaffected. */
const MAX_TRIES_PER_ADDRESS = 5;
/** Tries for one email from every address together before the email waits
 * everywhere. One address alone never reaches it: five tries stop that address
 * for the 15 minutes after which this count starts again. */
const MAX_TRIES_PER_EMAIL = 20;

/** The address_hash of the row that counts an email from every address. */
const EVERY_ADDRESS = "";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** staff_users.email is citext, so case never tells two emails apart. */
function emailKey(email: string): string {
  return sha256(email.toLowerCase());
}

/** The update for one existing count: starts again after 15 minutes without a
 * counted try, and starts the 15-minute wait on the try that reaches `limit`. */
function countOneMore(limit: "$4" | "$5"): string {
  return `do update set
       fail_count = case
         when a.updated_at <= now() - interval '15 minutes' then 1
         when a.fail_count + 1 >= ${limit} then 0
         else a.fail_count + 1
       end,
       locked_until = case
         when a.updated_at > now() - interval '15 minutes' and a.fail_count + 1 >= ${limit}
         then now() + interval '15 minutes'
       end,
       updated_at = now()
     where a.locked_until is null or a.locked_until <= now()`;
}

/**
 * Counts one staff sign-in, before the password is compared. Returns whether it
 * may be compared. A right password then removes the counts with
 * `clearStaffSignIns`.
 *
 * The check and the count are one statement, and each `on conflict` waits for
 * the row and judges its latest version, so tries that overlap are admitted one
 * at a time and never past a limit. The address is judged first and the email's
 * own row is written only for a try the address was allowed: refused tries add
 * nothing to it, or one address could make the email wait everywhere.
 */
export async function countStaffSignIn(email: string, address: string): Promise<boolean> {
  const admitted = await queryOne(
    `with from_address as (
       insert into staff_sign_in_attempts as a (email_hash, address_hash, fail_count)
       select $1::text, $2::text, 1
       where not exists (
         select 1 from staff_sign_in_attempts
         where email_hash = $1 and address_hash = $3 and locked_until > now()
       )
       on conflict (email_hash, address_hash) ${countOneMore("$4")}
       returning a.email_hash
     )
     insert into staff_sign_in_attempts as a (email_hash, address_hash, fail_count)
     select email_hash, $3::text, 1 from from_address
     on conflict (email_hash, address_hash) ${countOneMore("$5")}
     returning a.email_hash`,
    [emailKey(email), sha256(address), EVERY_ADDRESS, MAX_TRIES_PER_ADDRESS, MAX_TRIES_PER_EMAIL],
  );
  return admitted !== null;
}

/**
 * Removes an email's counts after a right password. Address rows go first, the
 * order `countStaffSignIn` takes them in, so the two never wait on each other.
 *
 * Also drops counts nobody has touched for a day, which mean nothing by then:
 * emails no account uses are counted too, and no sign-in would remove those.
 * `skip locked` leaves a row that is being counted right now.
 */
export async function clearStaffSignIns(email: string): Promise<void> {
  const key = emailKey(email);
  await query("delete from staff_sign_in_attempts where email_hash = $1 and address_hash <> $2", [
    key,
    EVERY_ADDRESS,
  ]);
  await query("delete from staff_sign_in_attempts where email_hash = $1 and address_hash = $2", [
    key,
    EVERY_ADDRESS,
  ]);
  await query(
    `delete from staff_sign_in_attempts where (email_hash, address_hash) in (
       select email_hash, address_hash from staff_sign_in_attempts
       where updated_at < now() - interval '1 day'
       for update skip locked
     )`,
  );
}
