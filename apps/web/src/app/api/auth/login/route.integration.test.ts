import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { closeTestDb, describeDb, resetDb, testDb } from "@/test/db";

/**
 * Driver sign-in's PIN limits against real Postgres: five tries for a name
 * from one address, twenty for the name from all addresses together, and sixty
 * sign-ins a minute from one address. The PIN counts live in SQL, so what holds
 * when requests overlap can only be shown here. PIN comparisons are counted at
 * bcrypt, because the limit is on comparisons made, not on the answers sent back.
 *
 * Only the session cookie a successful sign-in sets is mocked.
 */

vi.mock("@/lib/driver-session", () => ({
  setDriverSession: async () => undefined,
}));

const { POST: signIn } = await import("./route");

/** A new address per call: the per-minute limit is in memory, so it outlives a test. */
let lastAddress = 0;
function newAddress(): string {
  lastAddress += 1;
  return `10.1.${Math.floor(lastAddress / 250)}.${(lastAddress % 250) + 1}`;
}

function signInFrom(address: string, displayName: string, pin: string): Promise<Response> {
  return signIn(
    new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": address },
      body: JSON.stringify({ displayName, pin }),
    }),
  );
}

async function seedDriverWithPin(displayName: string, pin: string): Promise<string> {
  const { rows } = await testDb().query<{ id: string }>(
    "insert into drivers (display_name, is_guest, pin_hash) values ($1, false, $2) returning id",
    [displayName, bcrypt.hashSync(pin, 4)],
  );
  return rows[0]!.id;
}

function statuses(responses: Response[], status: number): number {
  return responses.filter((response) => response.status === status).length;
}

describeDb("POST /api/auth/login PIN limits against real Postgres", () => {
  const compare = vi.spyOn(bcrypt, "compare");

  beforeEach(async () => {
    await resetDb();
    compare.mockClear();
  });
  afterAll(closeTestDb);

  it("compares at most five PINs when twenty wrong tries overlap", async () => {
    await seedDriverWithPin("chuy", "1111");
    const address = newAddress();

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => signInFrom(address, "chuy", "2222")),
    );

    expect(compare).toHaveBeenCalledTimes(5);
    expect(statuses(responses, 401)).toBe(5);
    expect(statuses(responses, 429)).toBe(15);

    const refused = (await responses.find((response) => response.status === 429)!.json()) as {
      error: string;
      lockedUntil: string;
    };
    expect(refused.error).toBe("locked");
    const minutes = (new Date(refused.lockedUntil).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThan(16);
  });

  it("compares at most twenty PINs for a name when tries from many addresses overlap", async () => {
    await seedDriverWithPin("chuy", "1111");

    const responses = await Promise.all(
      Array.from({ length: 40 }, () => signInFrom(newAddress(), "chuy", "2222")),
    );

    expect(compare).toHaveBeenCalledTimes(20);
    expect(statuses(responses, 401)).toBe(20);
    expect((await signInFrom(newAddress(), "chuy", "1111")).status).toBe(429);
  });

  it("lets the driver in from another address while one address is locked", async () => {
    await seedDriverWithPin("chuy", "1111");
    const locked = newAddress();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await signInFrom(locked, "chuy", "2222")).status).toBe(401);
    }
    // Refused tries add nothing to the name's own count, however many there are.
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect((await signInFrom(locked, "chuy", "2222")).status).toBe(429);
    }

    expect((await signInFrom(newAddress(), "chuy", "1111")).status).toBe(200);
  });

  it("signs the driver in on the last try before the lock, and starts the counts again", async () => {
    await seedDriverWithPin("chuy", "1111");
    const address = newAddress();

    for (let round = 0; round < 2; round += 1) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect((await signInFrom(address, "chuy", "2222")).status).toBe(401);
      }
      expect((await signInFrom(address, "chuy", "1111")).status).toBe(200);
    }
    const { rows } = await testDb().query(
      `select driver_id from pin_attempts union all select driver_id from pin_attempts_by_address`,
    );
    expect(rows).toEqual([]);
  });

  it("does not count a try at its address while the whole name is locked", async () => {
    const chuy = await seedDriverWithPin("chuy", "1111");
    await testDb().query(
      "insert into pin_attempts (driver_id, locked_until) values ($1, now() + interval '15 minutes')",
      [chuy],
    );
    const address = newAddress();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect((await signInFrom(address, "chuy", "1111")).status).toBe(429);
    }
    expect(compare).not.toHaveBeenCalled();

    await testDb().query("update pin_attempts set locked_until = now() - interval '1 second'");
    expect((await signInFrom(address, "chuy", "1111")).status).toBe(200);
  });

  it("allows five more tries once an address's lock has run out", async () => {
    await seedDriverWithPin("chuy", "1111");
    const address = newAddress();
    for (let attempt = 0; attempt < 5; attempt += 1) await signInFrom(address, "chuy", "2222");
    await testDb().query(
      "update pin_attempts_by_address set locked_until = now() - interval '1 second'",
    );

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await signInFrom(address, "chuy", "2222")).status).toBe(401);
    }
    expect((await signInFrom(address, "chuy", "1111")).status).toBe(429);
  });

  it("starts the name's count again after 15 quiet minutes, so one address locks only itself", async () => {
    await seedDriverWithPin("chuy", "1111");
    const address = newAddress();
    for (let round = 0; round < 4; round += 1) {
      if (round > 0) {
        for (const table of ["pin_attempts", "pin_attempts_by_address"]) {
          await testDb().query(
            `update ${table} set updated_at = updated_at - interval '15 minutes',
                                 locked_until = locked_until - interval '15 minutes'`,
          );
        }
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await signInFrom(address, "chuy", "2222")).status).toBe(401);
      }
      expect((await signInFrom(address, "chuy", "1111")).status).toBe(429);
    }

    expect((await signInFrom(newAddress(), "chuy", "1111")).status).toBe(200);
  });

  it("answers a name nobody has as it answers a wrong PIN", async () => {
    await seedDriverWithPin("chuy", "1111");
    const address = newAddress();

    const wrongPin = await signInFrom(address, "chuy", "2222");
    const noSuchName = await signInFrom(address, "nobody", "2222");

    expect(noSuchName.status).toBe(wrongPin.status);
    expect(await noSuchName.text()).toBe(await wrongPin.text());
    expect(compare).toHaveBeenCalledTimes(2);
  });

  it("takes sixty sign-ins a minute from one address, then asks any name to wait", async () => {
    await seedDriverWithPin("chuy", "1111");
    const venue = newAddress();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      // Sixty full-cost comparisons take seconds, and none is under test here.
      compare.mockResolvedValueOnce(false as never);
      expect((await signInFrom(venue, "nobody", "2222")).status).toBe(401);
    }

    for (const name of ["chuy", "nobody"]) {
      const response = await signInFrom(venue, name, "1111");
      // Not 429, which the rig agent words as a name locked by wrong PINs.
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("60");
      expect(await response.json()).toEqual({ error: "rate_limited" });
    }
    expect((await signInFrom(newAddress(), "chuy", "1111")).status).toBe(200);
  });

  it("passes the read-only verify the owner runs after hand-applying 0013", async () => {
    const verify = readFileSync(
      join(__dirname, "../../../../../../../db/verify/0013_pin_attempts_by_address.sql"),
      "utf8",
    );
    const client = await testDb().connect();
    try {
      await client.query(
        `create temporary table schema_migrations (version text primary key);
         insert into schema_migrations values ('0013_pin_attempts_by_address.sql')`,
      );
      const { rows } = await client.query<{ check_name: string; ok: boolean }>(verify);

      expect(rows).toHaveLength(4);
      expect(rows.filter((check) => !check.ok)).toEqual([]);
    } finally {
      await client.query("drop table if exists pg_temp.schema_migrations");
      client.release();
    }
  });
});
