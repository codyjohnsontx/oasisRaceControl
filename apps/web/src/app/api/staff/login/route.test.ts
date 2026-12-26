import { beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";

/**
 * What the route tells /staff/login apart, and what it deliberately does not.
 *
 * Before this, every refusal here reached the page as one indistinguishable
 * 400/401/500 and the page rendered one message for all of them. The cases
 * below are the four an operator actually hits, and one of them - a wrong
 * email against a wrong password - must stay identical forever.
 */

const queryOne = vi.fn();
const setStaffSession = vi.fn();

vi.mock("@/lib/db", () => ({
  query: vi.fn(),
  queryOne: (...args: unknown[]) => queryOne(...args),
  isUniqueViolation: () => false,
}));
vi.mock("@/lib/staff", () => ({
  setStaffSession: (...args: unknown[]) => setStaffSession(...args),
}));

// The counts live in SQL: route.integration.test.ts covers them.
const countStaffSignIn = vi.fn();
vi.mock("@/lib/staff-sign-in-limit", () => ({
  countStaffSignIn: (...args: unknown[]) => countStaffSignIn(...args),
  clearStaffSignIns: vi.fn(),
}));

const { POST } = await import("./route");

/** A real hash of "correct-horse", so a wrong password fails a real compare. */
const KNOWN_HASH = bcrypt.hashSync("correct-horse", 6);

/** The rate limiter is module-level and keyed by IP, so every request gets its
 * own address - otherwise the per-minute limit would answer later tests. */
let nextIp = 0;
function post(body: unknown) {
  nextIp += 1;
  return new Request("http://localhost/api/staff/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${nextIp}` },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  queryOne.mockReset();
  setStaffSession.mockReset();
  countStaffSignIn.mockReset().mockResolvedValue(true);
});

describe("POST /api/staff/login", () => {
  it("names a too-short password, and refuses it before any lookup", async () => {
    const response = await POST(post({ email: "shift@oasis.test", password: "oasis12" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "password_too_short" });
    // Before any lookup is what makes it safe to say: the answer cannot depend
    // on whether that address has an account.
    expect(queryOne).not.toHaveBeenCalled();
  });

  it("names an empty password as too short, not as unreadable input", async () => {
    const response = await POST(post({ email: "shift@oasis.test", password: "" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "password_too_short" });
    expect(queryOne).not.toHaveBeenCalled();
  });

  it("names a malformed email, and refuses it before any lookup", async () => {
    const response = await POST(post({ email: "shift@oasis", password: "correct-horse" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_email" });
    expect(queryOne).not.toHaveBeenCalled();
  });

  it("still answers a body with a missing field as unreadable input", async () => {
    const response = await POST(post({ email: "shift@oasis.test" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_input" });
    expect(queryOne).not.toHaveBeenCalled();
  });

  it("answers a wrong email exactly as it answers a wrong password", async () => {
    queryOne.mockResolvedValueOnce(null); // no staff row for this address
    const noAccount = await POST(post({ email: "nobody@oasis.test", password: "correct-horse" }));

    queryOne.mockResolvedValueOnce({
      id: "staff-uuid",
      display_name: "Cody",
      password_hash: KNOWN_HASH,
    });
    const wrongPassword = await POST(post({ email: "staff@oasis.test", password: "wrong-horse" }));

    // Identical status AND identical body. Splitting these - even into two
    // codes that happen to render the same today - hands an attacker a list of
    // which addresses are staff accounts.
    const [noAccountBody, wrongPasswordBody] = [await noAccount.json(), await wrongPassword.json()];
    expect(noAccount.status).toBe(wrongPassword.status);
    expect(noAccount.status).toBe(401);
    expect(noAccountBody).toEqual(wrongPasswordBody);
    expect(wrongPasswordBody).toEqual({ error: "invalid_credentials" });
    expect(setStaffSession).not.toHaveBeenCalled();
  });

  it("says a server error is the site's problem, not the operator's typing", async () => {
    queryOne.mockRejectedValueOnce(new Error("connection refused"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await POST(post({ email: "staff@oasis.test", password: "correct-horse" }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "server_error" });
  });

  it.each([
    ["no account uses the email", null],
    ["the stored hash has the new cost", 12],
    ["the stored hash has an older cost", 6],
  ])("does one comparison at cost 12 when %s", async (_case, cost) => {
    queryOne.mockResolvedValueOnce(
      cost && { id: "staff-uuid", display_name: "Cody", password_hash: bcrypt.hashSync("correct-horse", cost) },
    );
    const compare = vi.spyOn(bcrypt, "compare");

    const response = await POST(post({ email: "staff@oasis.test", password: "wrong-horse" }));

    expect(response.status).toBe(401);
    const costs = compare.mock.calls.map(([, hash]) => bcrypt.getRounds(hash));
    expect(costs.filter((used) => used === 12)).toHaveLength(1);
    compare.mockRestore();
  });

  it("answers a try past the email's limit with locked, before any lookup", async () => {
    countStaffSignIn.mockResolvedValueOnce(false);

    const response = await POST(post({ email: "staff@oasis.test", password: "correct-horse" }));

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "locked" });
    expect(queryOne).not.toHaveBeenCalled();
  });

  it("keeps answering rate_limited with 429", async () => {
    const ip = "10.9.9.9";
    const attempt = () =>
      POST(
        new Request("http://localhost/api/staff/login", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: JSON.stringify({ email: "staff@oasis.test", password: "correct-horse" }),
        }),
      );
    // Refused before any comparison, so the thirty tries take no time.
    countStaffSignIn.mockResolvedValue(false);

    let last = await attempt();
    for (let i = 1; i < 30; i += 1) last = await attempt();
    await expect(last.json()).resolves.toEqual({ error: "locked" });

    last = await attempt();
    expect(last.status).toBe(429);
    await expect(last.json()).resolves.toEqual({ error: "rate_limited" });
  });

  it("still signs in a password that is long enough and correct", async () => {
    queryOne.mockResolvedValueOnce({
      id: "staff-uuid",
      display_name: "Cody",
      password_hash: KNOWN_HASH,
    });

    const response = await POST(post({ email: "staff@oasis.test", password: "correct-horse" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ displayName: "Cody" });
    expect(setStaffSession).toHaveBeenCalledWith({ userId: "staff-uuid", displayName: "Cody" });
  });
});
