import { SignJWT } from "jose";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import {
  assignmentRows,
  closeTestDb,
  describeDb,
  lapRows,
  resetDb,
  seedRig,
  seedStaff,
  testDb,
  type SeededRig,
} from "@/test/db";

/**
 * What a staff PIN reset does to the driver's sign-ins, against real Postgres
 * and through the app's own routes and pages: the driver's phones are signed
 * out, and the ride they are on, every other driver and the staff member are
 * not.
 *
 * Cookies are real. Each `Browser` holds the signed cookies the routes gave
 * it, and `on` says which browser is making the request.
 */

type Browser = Map<string, string>;
let browser: Browser = new Map();
vi.mock("next/headers", () => ({
  cookies: async () => {
    const jar = browser;
    return {
      get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
      set: (name: string, value: string) => void jar.set(name, value),
      delete: (name: string) => void jar.delete(name),
    };
  },
}));
vi.mock("next/navigation", () => ({ notFound: () => null, useRouter: () => ({}) }));
vi.mock("@/lib/monitor/run", () => ({ scheduleMonitor: () => {} }));

/** Runs once, between a sign-in's PIN check and the session it then sets. */
let afterPinCheck: (() => Promise<void>) | null = null;
vi.mock("@/lib/driver-auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/driver-auth")>();
  return {
    ...real,
    verifyPin: async (pin: string, hash: string) => {
      const matches = await real.verifyPin(pin, hash);
      const pending = afterPinCheck;
      afterPinCheck = null;
      await pending?.();
      return matches;
    },
  };
});

const { setStaffSession, getStaffUser } = await import("@/lib/staff");
const { SignInGate } = await import("@/components/sign-in-gate");
const { Portal } = await import("@/components/portal");
const { default: MePage } = await import("@/app/me/page");
const { default: CheckInPage } = await import("@/app/r/[token]/page");
const { default: LeaderboardsPage } = await import("@/app/leaderboards/page");
const { default: LeaguePage } = await import("@/app/league/page");
const { POST: resetPin } = await import("./route");
const { POST: register } = await import("../../auth/register/route");
const { POST: guest } = await import("../../auth/guest/route");
const { POST: login } = await import("../../auth/login/route");
const { POST: claim } = await import("../../auth/claim/route");
const { POST: checkIn } = await import("../../checkin/route");
const { POST: endRide } = await import("../../session/end/route");
const { GET: myLaps } = await import("../../me/laps/route");
const { GET: rigAssignment } = await import("../../agent/assignment/route");
const { POST: rigEvents } = await import("../../agent/events/route");

const NOBODY = "00000000-0000-4000-8000-000000000000";

function on<T>(which: Browser, act: () => T): T {
  browser = which;
  return act();
}

function post(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      host: "localhost",
      origin: "http://localhost",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

let addresses = 0;

/** A new profile, signed in on the phone that made it. Each comes from an
 * address of its own, or sign-up's per-address limit ends the suite early. */
async function newDriver(displayName: string, pin: string) {
  const phone: Browser = new Map();
  const from = { "x-forwarded-for": `10.0.0.${(addresses += 1)}` };
  const response = await on(phone, () =>
    register(post("/api/auth/register", { displayName, pin }, from)),
  );
  expect(response.status).toBe(200);
  const { driverId } = (await response.json()) as { driverId: string };
  return { id: driverId, phone };
}

async function signIn(displayName: string, pin: string, phone: Browser = new Map()) {
  const response = await on(phone, () => login(post("/api/auth/login", { displayName, pin })));
  return { status: response.status, phone };
}

/** The staff member's own browser, signed in. */
async function staffBrowser(): Promise<Browser> {
  const staff = await seedStaff("Counter Staff");
  const office: Browser = new Map();
  await on(office, () => setStaffSession(staff));
  return office;
}

async function reset(office: Browser, driverId: string, newPin: string): Promise<number> {
  const body = { driverId, newPin, confirmPin: newPin };
  return (await on(office, () => resetPin(post("/api/staff/reset-pin", body)))).status;
}

async function lapsStatus(phone: Browser): Promise<number> {
  return (await on(phone, () => myLaps())).status;
}

/** A driver cookie from before a session named the PIN it was issued under. */
async function cookieWithoutPinMark(
  driver: { id: string; name: string; isGuest?: boolean },
  issuedSecondsAgo: number,
): Promise<Browser> {
  const issuedAt = Math.floor(Date.now() / 1000) - issuedSecondsAgo;
  const token = await new SignJWT({ name: driver.name, guest: driver.isGuest ?? false })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(driver.id)
    .setAudience("driver")
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 180 * 24 * 60 * 60)
    .sign(new TextEncoder().encode(process.env.SESSION_SECRET!));
  return new Map([["oasis_driver", token]]);
}

function lapFrom(rig: SeededRig, rigAssignmentId: string, eventId: string) {
  return post(
    "/api/agent/events",
    {
      events: [
        {
          type: "LAP_COMPLETED",
          eventId,
          rigAssignmentId,
          trackName: "Spa-Francorchamps",
          trackConfig: "Grand Prix Pits",
          carName: "Porsche 911 GT3 R",
          lapTimeMs: 138_103,
          incidentDelta: 0,
          completedAt: new Date().toISOString(),
        },
      ],
    },
    { authorization: `Bearer ${rig.agentToken}` },
  );
}

describeDb("a driver's sign-ins when staff reset the PIN", () => {
  beforeEach(async () => {
    browser = new Map();
    afterPinCheck = null;
    await resetDb();
  });
  afterAll(closeTestDb);

  it("signs the driver out of every phone, on every route and page", async () => {
    const office = await staffBrowser();
    const rig = await seedRig(1);
    const chuy = await newDriver("chuy", "1111");
    const { phone: secondPhone } = await signIn("chuy", "1111");
    expect(await lapsStatus(chuy.phone)).toBe(200);
    expect(await lapsStatus(secondPhone)).toBe(200);

    expect(await reset(office, chuy.id, "4321")).toBe(200);

    for (const phone of [chuy.phone, secondPhone]) {
      expect(await lapsStatus(phone)).toBe(401);
      expect((await on(phone, () => endRide())).status).toBe(401);
      expect((await on(phone, () => claim(post("/api/auth/claim", { pin: "9999" })))).status).toBe(401);
      const checkin = await on(phone, () => checkIn(post("/api/checkin", { qrToken: rig.qrToken })));
      expect(checkin.status).toBe(401);

      expect((await on(phone, () => MePage())).type).toBe(SignInGate);
      const scan = await on(phone, () =>
        CheckInPage({ params: Promise.resolve({ token: rig.qrToken }) }),
      );
      expect(scan.props).toMatchObject({ signedInAs: null });
      expect((await on(phone, () => LeaderboardsPage())).props.viewerDriverId).toBeNull();
      const league = await on(phone, () => LeaguePage({ searchParams: Promise.resolve({}) }));
      expect(league.props.viewerDriverId).toBeNull();
    }
    expect(await assignmentRows()).toHaveLength(0);
  });

  it("signs the driver out even when staff set the same PIN again", async () => {
    const office = await staffBrowser();
    const chuy = await newDriver("chuy", "1111");

    expect(await reset(office, chuy.id, "1111")).toBe(200);

    expect(await lapsStatus(chuy.phone)).toBe(401);
  });

  it("lets the driver straight back in with the new PIN, on the same phone", async () => {
    const office = await staffBrowser();
    const rig = await seedRig(1);
    const chuy = await newDriver("chuy", "1111");
    expect(await reset(office, chuy.id, "4321")).toBe(200);
    expect(await lapsStatus(chuy.phone)).toBe(401);

    expect((await signIn("chuy", "4321", chuy.phone)).status).toBe(200);

    expect(await lapsStatus(chuy.phone)).toBe(200);
    expect((await on(chuy.phone, () => MePage())).type).toBe(Portal);
    const checkin = await on(chuy.phone, () =>
      checkIn(post("/api/checkin", { qrToken: rig.qrToken })),
    );
    await expect(checkin.json()).resolves.toMatchObject({ status: "checked_in" });
  });

  it("starts the laps page afresh when the next sign-in on the phone is another driver", async () => {
    const chuy = await newDriver("Chuy", "1111");
    const ana = await newDriver("Ana", "2222");

    // The page is keyed by driver, so React does not carry one driver's laps
    // over to the next.
    expect((await on(chuy.phone, () => MePage())).key).toBe(chuy.id);
    await signIn("Ana", "2222", chuy.phone);
    expect((await on(chuy.phone, () => MePage())).key).toBe(ana.id);
  });

  it("leaves another driver, and the staff member, signed in", async () => {
    const office = await staffBrowser();
    const chuy = await newDriver("chuy", "1111");
    const dana = await newDriver("Dana", "1111");

    expect(await reset(office, chuy.id, "4321")).toBe(200);

    expect(await lapsStatus(chuy.phone)).toBe(401);
    expect(await lapsStatus(dana.phone)).toBe(200);
    expect(await on(office, () => getStaffUser())).toMatchObject({ displayName: "Counter Staff" });
  });

  it("leaves a ride going: the rig keeps its driver and the next lap is theirs", async () => {
    const office = await staffBrowser();
    const rig = await seedRig(1);
    const chuy = await newDriver("chuy", "1111");
    await on(chuy.phone, () => checkIn(post("/api/checkin", { qrToken: rig.qrToken })));
    const [ride] = await assignmentRows();
    expect(ride!.driver_id).toBe(chuy.id);

    expect(await reset(office, chuy.id, "4321")).toBe(200);
    expect(await lapsStatus(chuy.phone)).toBe(401);

    const poll = await rigAssignment(
      new Request("http://localhost/api/agent/assignment", {
        headers: { authorization: `Bearer ${rig.agentToken}` },
      }),
    );
    await expect(poll.json()).resolves.toMatchObject({
      assignment: { id: ride!.id, driver: { id: chuy.id, displayName: "chuy" } },
    });
    expect((await rigEvents(lapFrom(rig, ride!.id, "evt-after-reset"))).status).toBe(200);
    expect(await lapRows()).toEqual([
      expect.objectContaining({
        event_id: "evt-after-reset",
        driver_id: chuy.id,
        rig_assignment_id: ride!.id,
        is_valid: true,
      }),
    ]);
    expect((await assignmentRows())[0]!.ended_at).toBeNull();

    // Signed back in, the driver finds the same ride and can end it.
    await signIn("chuy", "4321", chuy.phone);
    await expect((await on(chuy.phone, () => endRide())).json()).resolves.toEqual({ ended: true });
  });

  it("signs nobody out when the reset fails", async () => {
    const office = await staffBrowser();
    const chuy = await newDriver("chuy", "1111");
    // The audit row is the reset's last write, so the PIN has already been
    // updated inside the transaction when this refuses it.
    await testDb().query(
      "alter table audit_log add constraint refuse_reset check (action <> 'reset_pin')",
    );
    try {
      expect(await reset(office, chuy.id, "4321")).toBe(500);
    } finally {
      await testDb().query("alter table audit_log drop constraint refuse_reset");
    }
    expect(await reset(office, NOBODY, "4321")).toBe(404);
    expect(await reset(new Map(), chuy.id, "4321")).toBe(403);

    expect(await lapsStatus(chuy.phone)).toBe(200);
    // The same phone is signed out once a reset does go through.
    expect(await reset(office, chuy.id, "4321")).toBe(200);
    expect(await lapsStatus(chuy.phone)).toBe(401);
  });

  it("does not leave a phone signed in on the old PIN when the reset lands mid sign-in", async () => {
    const office = await staffBrowser();
    const chuy = await newDriver("chuy", "1111");
    const late: Browser = new Map();

    // The old PIN is checked and matches, then the reset is saved, then the
    // sign-in hands out its cookie.
    afterPinCheck = async () => {
      expect(await reset(office, chuy.id, "4321")).toBe(200);
      browser = late;
    };
    await signIn("chuy", "1111", late);

    expect(late.has("oasis_driver")).toBe(true);
    expect(await lapsStatus(late)).toBe(401);
    expect((await signIn("chuy", "4321", late)).status).toBe(200);
    expect(await lapsStatus(late)).toBe(200);
  });

  it("signs a guest out when staff give them a PIN, and not when they set their own", async () => {
    const office = await staffBrowser();
    const phone: Browser = new Map();
    const made = await on(phone, () => guest(post("/api/auth/guest", { displayName: "Walk In" })));
    const { driverId } = (await made.json()) as { driverId: string };
    expect(await lapsStatus(phone)).toBe(200);

    const saved = await on(phone, () => claim(post("/api/auth/claim", { pin: "2468" })));
    expect(saved.status).toBe(200);
    expect(await lapsStatus(phone)).toBe(200);

    const other: Browser = new Map();
    const second = await on(other, () => guest(post("/api/auth/guest", { displayName: "Walk On" })));
    const { driverId: secondId } = (await second.json()) as { driverId: string };
    expect(await reset(office, secondId, "4321")).toBe(200);
    expect(await lapsStatus(other)).toBe(401);
    expect(await lapsStatus(phone)).toBe(200);
    expect(await reset(office, driverId, "4321")).toBe(200);
    expect(await lapsStatus(phone)).toBe(401);
  });

  it("keeps a cookie from before the PIN mark signed in until its driver's PIN is reset", async () => {
    const office = await staffBrowser();
    const chuy = await newDriver("chuy", "1111");
    const dana = await newDriver("Dana", "2222");
    const chuyOld = await cookieWithoutPinMark({ id: chuy.id, name: "chuy" }, 3600);
    const danaOld = await cookieWithoutPinMark({ id: dana.id, name: "Dana" }, 3600);
    const { rows } = await testDb().query<{ id: string }>(
      "insert into drivers (display_name, is_guest) values ('Walk In', true) returning id",
    );
    const guestOld = await cookieWithoutPinMark(
      { id: rows[0]!.id, name: "Walk In", isGuest: true },
      3600,
    );
    for (const phone of [chuyOld, danaOld, guestOld]) expect(await lapsStatus(phone)).toBe(200);

    expect(await reset(office, chuy.id, "4321")).toBe(200);

    expect(await lapsStatus(chuyOld)).toBe(401);
    expect(await lapsStatus(danaOld)).toBe(200);
    expect(await lapsStatus(guestOld)).toBe(200);
    // One issued in the same second as the reset counts as an old one.
    const sameSecond = await cookieWithoutPinMark({ id: chuy.id, name: "chuy" }, 0);
    expect(await lapsStatus(sameSecond)).toBe(401);
  });

  it("answers 500, not signed out, when the database cannot be asked", async () => {
    const chuy = await newDriver("chuy", "1111");
    const rig = await seedRig(1);
    await testDb().query("alter table drivers rename to drivers_away");
    try {
      expect(await lapsStatus(chuy.phone)).toBe(500);
      expect((await on(chuy.phone, () => endRide())).status).toBe(500);
      expect((await on(chuy.phone, () => claim(post("/api/auth/claim", { pin: "9999" })))).status).toBe(500);
      const checkin = await on(chuy.phone, () =>
        checkIn(post("/api/checkin", { qrToken: rig.qrToken })),
      );
      expect(checkin.status).toBe(500);
    } finally {
      await testDb().query("alter table drivers_away rename to drivers");
    }
    expect(await lapsStatus(chuy.phone)).toBe(200);
  });
});
