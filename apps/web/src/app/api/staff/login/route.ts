import { z } from "zod";
import bcrypt from "bcryptjs";
import { queryOne } from "@/lib/db";
import { setStaffSession } from "@/lib/staff";
import { parseJsonBody } from "@/lib/http";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { MIN_STAFF_PASSWORD_LENGTH } from "@/lib/staff-login-refusal";
import { clearStaffSignIns, countStaffSignIn } from "@/lib/staff-sign-in-limit";

// Email format and password length are checked below rather than in the
// schema so each refusal can name its rule. A body that fails the schema is
// answered "invalid_input", which cannot tell the operator which rule it broke
// - the whole point of the 2026-09-13 incident. Both are safe to say before any
// lookup: they describe what was typed, never whether an account exists.
const body = z.object({ email: z.string(), password: z.string().max(200) });
const emailAddress = z.email();

// Compared against when no account uses the email, so that answer takes the
// same work as a wrong password. Its cost, 12, is the one new staff password
// hashes are made with (docs/deploy.md, section 1); change the two together.
const DUMMY_HASH = "$2b$12$Qa9uqadybCtvD1hUuIwzqOMnyOm.UCY9Ro1mEnw3B9fyAlkFH0GsG";

export async function POST(request: Request) {
  const address = clientIp(request);
  // Every device in the venue shares one public address, so this one is sized
  // for everybody there: one person's tries are held by countStaffSignIn below.
  if (!rateLimit(`staff-login:${address}`, 30, 60_000)) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }

  const input = await parseJsonBody(request, body);
  if (input instanceof Response) return input;

  if (!emailAddress.safeParse(input.email).success) {
    return Response.json({ error: "invalid_email" }, { status: 400 });
  }
  if (input.password.length < MIN_STAFF_PASSWORD_LENGTH) {
    return Response.json({ error: "password_too_short" }, { status: 400 });
  }

  try {
    // Counted before the lookup, so the answer is the same for any email, and
    // before the comparison, so overlapping tries cannot share a count.
    if (!(await countStaffSignIn(input.email, address))) {
      return Response.json({ error: "locked" }, { status: 429 });
    }

    const staff = await queryOne<{
      id: string;
      display_name: string;
      password_hash: string;
    }>(
      "select id, display_name, password_hash from staff_users where email = $1",
      [input.email],
    );

    if (!staff) {
      await bcrypt.compare(input.password, DUMMY_HASH);
      return Response.json({ error: "invalid_credentials" }, { status: 401 });
    }
    if (!(await bcrypt.compare(input.password, staff.password_hash))) {
      // A hash made at a lower cost compares faster, so make up the difference.
      if (bcrypt.getRounds(staff.password_hash) < bcrypt.getRounds(DUMMY_HASH)) {
        await bcrypt.compare(input.password, DUMMY_HASH);
      }
      return Response.json({ error: "invalid_credentials" }, { status: 401 });
    }

    await clearStaffSignIns(input.email);
    await setStaffSession({ userId: staff.id, displayName: staff.display_name });
    return Response.json({ displayName: staff.display_name });
  } catch (error) {
    console.error("[staff/login] failed", (error as Error).message);
    return Response.json({ error: "server_error" }, { status: 500 });
  }
}
