import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { closeTestDb, describeDb, resetDb, testDb } from "@/test/db";

/**
 * Staff sign-in's limits against real Postgres: five tries for an email from
 * one address, twenty for the email from all addresses together. The counts
 * live in SQL, so what holds when requests overlap, or when another server
 * answers, can only be shown here. Password comparisons are counted at bcrypt,
 * because the limit is on comparisons made, not on the answers sent back.
 *
 * Only the session cookie a successful sign-in sets is mocked.
 */

vi.mock("@/lib/staff", () => ({ setStaffSession: async () => undefined }));

type SignIn = (request: Request) => Promise<Response>;

/** The route as a server that has just started holds it: nothing in memory. */
async function freshServer(): Promise<SignIn> {
  vi.resetModules();
  return (await import("./route")).POST;
}

const EMAIL = "shift@oasis.test";
const PASSWORD = "correct-horse";
const WRONG = "wrong-horse";

let lastAddress = 0;
function newAddress(): string {
  lastAddress += 1;
  return `10.2.0.${lastAddress}`;
}

function request(address: string, email: string, password: string): Request {
  return new Request("http://localhost/api/staff/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": address },
    body: JSON.stringify({ email, password }),
  });
}

function statuses(responses: Response[], status: number): number {
  return responses.filter((response) => response.status === status).length;
}

/** An account whose hash has a lower cost than new ones, as existing ones do. */
async function addStaff(email: string): Promise<void> {
  await testDb().query(
    "insert into staff_users (email, password_hash, display_name) values ($1, $2, 'Shift')",
    [email, bcrypt.hashSync(PASSWORD, 4)],
  );
}

/** Lets time pass for every stored count. */
async function age(interval: string): Promise<void> {
  await testDb().query(
    `update staff_sign_in_attempts set updated_at = updated_at - $1::interval,
                                       locked_until = locked_until - $1::interval`,
    [interval],
  );
}

describeDb("POST /api/staff/login limits against real Postgres", () => {
  // The route's stand-in hash takes a quarter of a second to compare and never
  // matches, so that one comparison is skipped here; route.test.ts covers it.
  const realCompare = bcrypt.compare.bind(bcrypt);
  const compare = vi
    .spyOn(bcrypt, "compare")
    .mockImplementation(async (password: string, hash: string) =>
      hash.startsWith("$2b$12$") ? false : realCompare(password, hash),
    );
  let signIn: SignIn;

  beforeEach(async () => {
    await resetDb();
    await addStaff(EMAIL);
    signIn = await freshServer();
    compare.mockClear();
  });
  afterAll(closeTestDb);

  it("keeps an address's count for an email when another server answers", async () => {
    const address = newAddress();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const server = await freshServer();
      expect((await server(request(address, EMAIL, WRONG))).status).toBe(401);
    }

    const server = await freshServer();
    const response = await server(request(address, EMAIL, PASSWORD));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "locked" });
  });

  it("admits five tries for an email when twenty from one address overlap", async () => {
    const address = newAddress();
    const servers = [signIn, await freshServer()];

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, attempt) =>
        servers[attempt % 2](request(address, EMAIL, WRONG)),
      ),
    );

    expect(statuses(responses, 401)).toBe(5);
    expect(statuses(responses, 429)).toBe(15);
    // Two each: the account's own lower-cost hash, then the made-up difference.
    expect(compare).toHaveBeenCalledTimes(10);
  });

  it("admits twenty tries for an email when forty addresses overlap", async () => {
    const responses = await Promise.all(
      Array.from({ length: 40 }, () => signIn(request(newAddress(), EMAIL, WRONG))),
    );

    expect(statuses(responses, 401)).toBe(20);
    expect(statuses(responses, 429)).toBe(20);
    expect((await signIn(request(newAddress(), EMAIL, PASSWORD))).status).toBe(429);

    await age("15 minutes");
    expect((await signIn(request(newAddress(), EMAIL, PASSWORD))).status).toBe(200);
  });

  it("leaves other staff at the same address, and the same email elsewhere, unaffected", async () => {
    await addStaff("manager@oasis.test");
    const venue = newAddress();
    // Refused tries add nothing to the email's own count, however many there are.
    for (let attempt = 0; attempt < 25; attempt += 1) {
      if (attempt % 10 === 0) signIn = await freshServer();
      await signIn(request(venue, EMAIL, WRONG));
    }
    expect((await signIn(request(venue, EMAIL, PASSWORD))).status).toBe(429);

    expect((await signIn(request(venue, "manager@oasis.test", PASSWORD))).status).toBe(200);
    expect((await signIn(request(newAddress(), EMAIL, PASSWORD))).status).toBe(200);
  });

  it("allows an address again once its 15 minutes have passed", async () => {
    const address = newAddress();
    for (let attempt = 0; attempt < 5; attempt += 1) await signIn(request(address, EMAIL, WRONG));
    await age("14 minutes");
    expect((await signIn(request(address, EMAIL, PASSWORD))).status).toBe(429);
    await age("1 minute");

    expect((await signIn(request(address, EMAIL, PASSWORD))).status).toBe(200);
  });

  it("starts both counts again after 15 quiet minutes", async () => {
    const address = newAddress();
    for (let round = 0; round < 6; round += 1) {
      signIn = await freshServer();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect((await signIn(request(address, EMAIL, WRONG))).status).toBe(401);
      }
      await age("15 minutes");
    }
    expect((await signIn(request(address, EMAIL, PASSWORD))).status).toBe(200);
  });

  it("removes the email's counts on a right password, and counts a day old", async () => {
    const address = newAddress();
    await signIn(request(address, "nobody@oasis.test", WRONG));
    await age("25 hours");
    await signIn(request(address, "someone@oasis.test", WRONG));
    for (let attempt = 0; attempt < 4; attempt += 1) await signIn(request(address, EMAIL, WRONG));

    expect((await signIn(request(address, EMAIL, PASSWORD))).status).toBe(200);

    const { rows } = await testDb().query("select distinct email_hash from staff_sign_in_attempts");
    expect(rows).toHaveLength(1);
  });

  it("answers an email nobody has as it answers a wrong password, up to and past the limit", async () => {
    const answers = async (email: string) => {
      const address = newAddress();
      const seen: string[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const response = await signIn(request(address, email, WRONG));
        seen.push(`${response.status} ${await response.text()}`);
      }
      return seen;
    };

    expect(await answers("nobody@oasis.test")).toEqual(await answers(EMAIL));
  });

  it("counts an email the same however its letters are cased", async () => {
    const address = newAddress();
    for (let attempt = 0; attempt < 5; attempt += 1) await signIn(request(address, EMAIL, WRONG));

    expect((await signIn(request(address, EMAIL.toUpperCase(), PASSWORD))).status).toBe(429);
  });

  it("signs in with a hash made in SQL at cost 12, as deploy.md says to make one", async () => {
    await testDb().query(
      "update staff_users set password_hash = crypt($1, gen_salt('bf', 12)) where email = $2",
      [PASSWORD, EMAIL],
    );
    expect((await signIn(request(newAddress(), EMAIL, PASSWORD))).status).toBe(200);
  });

  it("passes the read-only verify the owner runs after applying 0015", async () => {
    const verify = readFileSync(
      join(__dirname, "../../../../../../../db/verify/0015_staff_sign_in_attempts.sql"),
      "utf8",
    );
    const client = await testDb().connect();
    try {
      await client.query(
        `create temporary table schema_migrations (version text primary key);
         insert into schema_migrations values ('0015_staff_sign_in_attempts.sql')`,
      );
      const { rows } = await client.query<{ check_name: string; ok: boolean }>(verify);

      expect(rows).toHaveLength(3);
      expect(rows.filter((check) => !check.ok)).toEqual([]);
    } finally {
      await client.query("drop table if exists pg_temp.schema_migrations");
      client.release();
    }
  });
});
