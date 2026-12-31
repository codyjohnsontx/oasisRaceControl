import { readdirSync } from "node:fs";
import { SignJWT } from "jose";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeTestDb,
  describeDb,
  homeVenueId,
  openAssignment,
  openLeagueRound,
  resetDb,
  seedDriver,
  seedRig,
  seedStaff,
  seedVenue,
  testDb,
} from "@/test/db";
import type { StaffUser } from "@/lib/staff";

/**
 * Two venues, and every staff route and page tried from the wrong one
 * (lib/staff-venue.ts). Three things must hold for each: staff of another
 * venue change nothing, what they are told is exactly what an id that does not
 * exist gets, and the venue's own staff and a network admin still get through.
 *
 * Sessions are real: a signed cookie read by the real getStaffUser. The cookie
 * is signed here and names only the staff member, never a venue, so every case
 * below also shows that such a session works and gets its venue from the row.
 */

let cookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (cookie ? { value: cookie } : undefined) }),
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
// What the monitor routes do once they are allowed to; neither is on trial here.
const runMonitor = vi.fn(async () => ({ evaluated: false }));
const postDiscord = vi.fn(async () => ({ status: "sent" }));
vi.mock("@/lib/monitor/run", () => ({
  runMonitor,
  scheduleMonitor: () => {},
  scheduleDiagnoses: () => {},
}));
vi.mock("@/lib/monitor/discord", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitor/discord")>()),
  postDiscord,
}));

const { getStaffUser } = await import("@/lib/staff");
const { getActiveSeason } = await import("@/lib/league-queries");
const { loadSnapshot } = await import("@/lib/monitor/store");
const { default: StaffPage } = await import("@/app/staff/page");
const { default: RigHealthPage } = await import("@/app/staff/rigs/page");
const { GET: findDrivers } = await import("./drivers/route");
const { POST: openRound } = await import("./league/open-round/route");
const { POST: rollSeason } = await import("./league/roll-season/route");

const NOBODY = "00000000-0000-4000-8000-000000000000";
const COMBO = { trackName: "Spa-Francorchamps", carName: "Porsche 911 GT3 R" };

async function signIn(staff: Pick<StaffUser, "userId" | "displayName">): Promise<void> {
  cookie = await new SignJWT({ name: staff.displayName })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(staff.userId)
    .setAudience("staff")
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(new TextEncoder().encode(process.env.SESSION_SECRET));
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/staff", {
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

async function answer(response: Response) {
  return { status: response.status, body: await response.json() };
}

/** Everything a staff route can write, so "changed nothing" means all of it. */
async function everything(): Promise<string> {
  const tables = [
    "rig_assignments", "laps", "drivers", "pin_attempts", "leagues", "league_seasons",
    "league_rounds", "league_race_results", "featured_combos", "monitor_state", "audit_log",
  ];
  const rows = [];
  for (const table of tables) {
    rows.push((await testDb().query(`select to_jsonb(t) as r from ${table} t order by 1`)).rows);
  }
  return JSON.stringify(rows);
}

type Shop = { venueId: string; staff: StaffUser; rigId: string; driverId: string; lapId: string };

let home: Shop;
let away: Shop;
let admin: StaffUser;
/** Tonight's round, open at the away venue - the database still holds one at a time. */
let awayRoundId: string;

async function seedShop(venueId: string, rigNumber: number, name: string): Promise<Shop> {
  const rig = await seedRig(rigNumber, venueId);
  const driver = await seedDriver(`${name} Racer`);
  const assignment = await openAssignment(rig.id, driver.id);
  const lap = await testDb().query<{ id: string }>(
    `insert into laps (event_id, rig_id, rig_assignment_id, driver_id, track_name, car_name,
                       lap_time_ms, is_valid, completed_at)
     values ($1, $2, $3, $4, $5, $6, 138000, true, now()) returning id`,
    [`evt-${name}`, rig.id, assignment, driver.id, COMBO.trackName, `${name} car`],
  );
  await testDb().query(
    `insert into laps (event_id, rig_id, track_name, car_name, lap_time_ms, is_valid,
                       invalid_reason, unattributed_cause, completed_at)
     values ($1, $2, $3, $4, 139000, false, 'UNATTRIBUTED', 'nobody_checked_in', now())`,
    [`evt-${name}-unclaimed`, rig.id, COMBO.trackName, `${name} car`],
  );
  return {
    venueId,
    staff: await seedStaff(`${name} Staff`, { venueId }),
    rigId: rig.id,
    driverId: driver.id,
    lapId: lap.rows[0]!.id,
  };
}

/** One call per route that names a target, and the id it names at the away venue. */
type Targeted = { body: (id: string) => object; target: () => string };
const TARGETED: Record<string, Targeted> = {
  "clear-rig": { body: (rigId) => ({ rigId }), target: () => away.rigId },
  "lap-validity": {
    body: (lapId) => ({ lapId, action: "invalidate", reason: "protest" }),
    target: () => away.lapId,
  },
  "reset-pin": {
    body: (driverId) => ({ driverId, newPin: "4321", confirmPin: "4321" }),
    target: () => away.driverId,
  },
  "league/close-round": { body: (roundId) => ({ roundId }), target: () => awayRoundId },
  "league/race-result": {
    body: (roundId) => ({
      roundId,
      finishers: [away.driverId],
      dnf: [],
      capturedThrough: null,
    }),
    target: () => awayRoundId,
  },
};
/** The routes that act on the one rig monitor, which serves the home venue. */
const MONITOR: Record<string, object> = {
  "event-mode": { mode: "on" },
  "monitor/run": {},
  "monitor/test-message": {},
};
/** Routes with a case of their own below. */
const OTHERS = ["drivers", "league/open-round", "league/roll-season"];
/** Routes that touch no venue's data. */
const SESSION = ["login", "logout"];

const HANDLERS: Record<string, { POST: (request: Request) => Promise<Response> }> = {
  "clear-rig": await import("./clear-rig/route"),
  "lap-validity": await import("./lap-validity/route"),
  "reset-pin": await import("./reset-pin/route"),
  "league/close-round": await import("./league/close-round/route"),
  "league/race-result": await import("./league/race-result/route"),
  "event-mode": await import("./event-mode/route"),
  "monitor/run": await import("./monitor/run/route"),
  "monitor/test-message": await import("./monitor/test-message/route"),
  "league/open-round": { POST: openRound },
  "league/roll-season": { POST: rollSeason },
};

async function call(route: string, body: object) {
  return answer(await HANDLERS[route]!.POST(post(body)));
}

it("covers every staff route there is", () => {
  const routes = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("route.ts"))
    .map((file) => file.replaceAll("\\", "/").replace(/\/route\.ts$/, ""));
  expect(routes.sort()).toEqual(
    [...Object.keys(TARGETED), ...Object.keys(MONITOR), ...OTHERS, ...SESSION].sort(),
  );
});

describeDb("staff of two venues", () => {
  beforeEach(async () => {
    cookie = undefined;
    vi.clearAllMocks();
    await resetDb();
    const homeId = await homeVenueId();
    await testDb().query("insert into monitor_state (id, venue_id) values (1, $1)", [homeId]);
    home = await seedShop(homeId, 1, "Home");
    away = await seedShop(await seedVenue("Second Venue"), 2, "Away");
    admin = await seedStaff("Network Admin", { isNetworkAdmin: true });
    awayRoundId = await openLeagueRound({
      trackName: COMBO.trackName,
      carName: "Away car",
      venueId: away.venueId,
    });
  });
  afterAll(closeTestDb);

  describe.each(Object.entries(TARGETED))("%s", (route, { body, target }) => {
    it("tells another venue's staff only what an unknown id gets, and changes nothing", async () => {
      const before = await everything();
      await signIn(home.staff);

      const refused = await call(route, body(target()));

      expect(refused).toEqual(await call(route, body(NOBODY)));
      expect(await everything()).toBe(before);
    });

    it.each(["the venue's own staff", "a network admin"])("works for %s", async (who) => {
      const before = await everything();
      await signIn(who === "a network admin" ? admin : away.staff);

      expect((await call(route, body(target()))).status).toBe(200);
      expect(await everything()).not.toBe(before);
    });
  });

  describe.each(Object.entries(MONITOR))("%s", (route, body) => {
    it("is not there for staff of a venue the monitor does not serve", async () => {
      const before = await everything();
      await signIn(away.staff);

      expect(await call(route, body)).toEqual({ status: 404, body: { error: "not_found" } });
      expect(await everything()).toBe(before);
      expect(runMonitor).not.toHaveBeenCalled();
      expect(postDiscord).not.toHaveBeenCalled();
    });

    it("works for the venue's own staff and for a network admin", async () => {
      // Its own venue's flag is not what lets an admin in.
      const awayAdmin = await seedStaff("Away Admin", { venueId: away.venueId, isNetworkAdmin: true });
      for (const staff of [home.staff, awayAdmin]) {
        await signIn(staff);
        expect((await call(route, body)).status).toBe(200);
      }
    });
  });

  describe.each(Object.keys(HANDLERS))("%s", (route) => {
    it("takes a JSON request from the staff page's own origin, and no other", async () => {
      // Opening a round and rolling a season both need no round open.
      if (OTHERS.includes(route)) {
        await testDb().query("update league_rounds set closed_at = now()");
      }
      await signIn(route in MONITOR ? home.staff : away.staff);
      const targeted = TARGETED[route];
      const body = targeted?.body(targeted.target()) ?? MONITOR[route] ?? COMBO;
      const send = async (headers?: Record<string, string>) =>
        answer(await HANDLERS[route]!.POST(post(body, headers)));
      const before = await everything();

      expect(await send({ origin: "https://elsewhere.example" })).toEqual({
        status: 403,
        body: { error: "cross_origin" },
      });
      expect(await send({ "content-type": "text/plain" })).toEqual({
        status: 415,
        body: { error: "unsupported_media_type" },
      });
      expect(await everything()).toBe(before);

      expect((await send()).status).toBe(200);
    });
  });

  describe("drivers", () => {
    async function found(name: string) {
      const response = await findDrivers(new Request(`http://localhost/api/staff/drivers?name=${name}`));
      const { drivers } = (await response.json()) as {
        drivers: Array<{ display_name: string; lap_count: number }>;
      };
      return drivers.map((driver) => [driver.display_name, driver.lap_count]);
    }

    it("lists only racers who have checked in here, and all of them for a network admin", async () => {
      await signIn(home.staff);
      expect(await found("Racer")).toEqual([["Home Racer", 1]]);
      await signIn(admin);
      expect(await found("Racer")).toEqual([["Away Racer", 1], ["Home Racer", 1]]);
    });

    it("lets any counter help a racer who has not checked in anywhere yet", async () => {
      const newcomer = await seedDriver("New Racer");
      await signIn(home.staff);
      expect(await found("New")).toEqual([["New Racer", 0]]);
      expect((await call("reset-pin", TARGETED["reset-pin"]!.body(newcomer.id))).status).toBe(200);
    });

    it("waits for a racer's first check-in, and leaves them to the venue it was at", async () => {
      const newcomer = await seedDriver("New Racer");
      await signIn(home.staff);
      const checkIn = await testDb().connect();
      try {
        await checkIn.query("update rig_assignments set ended_at = now(), end_reason = 'driver_ended'");
        await checkIn.query("begin");
        await checkIn.query("insert into rig_assignments (rig_id, driver_id) values ($1, $2)", [
          away.rigId,
          newcomer.id,
        ]);
        const reset = call("reset-pin", TARGETED["reset-pin"]!.body(newcomer.id));
        // The reset is waiting on this check-in, not finished without it.
        await vi.waitFor(async () => {
          const { rows } = await testDb().query(
            "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
          );
          expect(rows).toHaveLength(1);
        });
        await checkIn.query("commit");

        expect(await reset).toEqual({ status: 404, body: { error: "not_found" } });
      } finally {
        await checkIn.query("rollback");
        checkIn.release();
      }
    });

    it("lists a racer who drives at both, with only the laps driven here", async () => {
      await testDb().query("update rig_assignments set ended_at = now(), end_reason = 'driver_ended'");
      await openAssignment(home.rigId, away.driverId);
      await signIn(home.staff);
      expect(await found("Away")).toEqual([["Away Racer", 0]]);
    });
  });

  it("opens a round in the staff member's own league", async () => {
    await testDb().query("update league_rounds set closed_at = now()");
    await signIn(home.staff);

    expect((await openRound(post(COMBO))).status).toBe(200);

    const { rows } = await testDb().query(
      `select lg.venue_id from league_rounds r join league_seasons s on s.id = r.season_id
       join leagues lg on lg.id = s.league_id where r.closed_at is null`,
    );
    expect(rows).toEqual([{ venue_id: home.venueId }]);
  });

  it("does not name another venue's open round when it refuses to open one", async () => {
    await signIn(home.staff);
    expect(await answer(await openRound(post(COMBO)))).toEqual({
      status: 409,
      body: { error: "round_already_open" },
    });
    await signIn(away.staff);
    expect((await answer(await openRound(post(COMBO)))).body).toEqual({
      error: "round_already_open",
      roundId: awayRoundId,
    });
  });

  it("rolls only the staff member's own season, whatever is open elsewhere", async () => {
    const awaySeason = await getActiveSeason(away.venueId);
    await signIn(home.staff);
    // Home has no season yet, and is not told that another venue has.
    expect((await rollSeason(post({}))).status).toBe(404);

    await testDb().query(
      `with l as (insert into leagues (name, venue_id) values ('Home League', $1) returning id)
       insert into league_seasons (league_id, name) select id, 'Old month' from l`,
      [home.venueId],
    );
    expect((await rollSeason(post({}))).status).toBe(200);
    expect((await getActiveSeason(home.venueId))?.name).not.toBe("Old month");
    expect(await getActiveSeason(away.venueId)).toEqual(awaySeason);
  });

  it("shows each venue its own dashboard, and a network admin both venues' rigs and laps", async () => {
    async function dashboard(staff: StaffUser) {
      await signIn(staff);
      const { props } = await StaffPage();
      return {
        rigs: props.rigs.map((rig: { rig_number: number }) => rig.rig_number),
        laps: props.laps.map((lap: { car_name: string }) => lap.car_name).sort(),
        unclaimed: props.unattributedLapTotal,
        round: props.league.openRound?.id ?? null,
        combos: props.league.comboOptions.map((combo: { car_name: string }) => combo.car_name),
        boards: props.boardLinks.length > 0,
      };
    }

    expect(await dashboard(home.staff)).toEqual({
      rigs: [1], laps: ["Home car"], unclaimed: 1, round: null, combos: ["Home car"], boards: true,
    });
    expect(await dashboard(away.staff)).toEqual({
      rigs: [2], laps: ["Away car"], unclaimed: 1, round: awayRoundId, combos: ["Away car"], boards: false,
    });
    expect(await dashboard(admin)).toEqual({
      rigs: [1, 2], laps: ["Away car", "Home car"], unclaimed: 2, round: null, combos: ["Home car"], boards: true,
    });
  });

  it("shows rig health to the venue the monitor serves, with that venue's rigs", async () => {
    await signIn(home.staff);
    const { props } = await RigHealthPage();
    expect(props.tiles.map((tile: { id: string }) => tile.id)).toEqual([home.rigId]);

    await signIn(away.staff);
    await expect(RigHealthPage()).rejects.toThrow("redirect /staff");
  });

  it("judges only the rigs, laps and moves of the venue the monitor serves", async () => {
    await testDb().query("update rig_assignments set ended_at = now(), end_reason = 'moved'");

    const watched = await loadSnapshot(testDb(), Date.now());
    expect(watched.rigs.map((rig) => rig.id)).toEqual([home.rigId]);
    expect(new Set(watched.laps.map((lap) => lap.rigId))).toEqual(new Set([home.rigId]));
    expect(watched.moves.map((move) => move.fromRigId)).toEqual([home.rigId]);

    // With no venue set, every rig is still watched.
    await testDb().query("update monitor_state set venue_id = null");
    expect((await loadSnapshot(testDb(), Date.now())).rigs).toHaveLength(2);
  });

  it("follows the staff row, not the cookie, so a change applies on the next request", async () => {
    await signIn(home.staff);
    expect(await getStaffUser()).toEqual(home.staff);

    await testDb().query("update staff_users set venue_id = $2, is_network_admin = true where id = $1", [
      home.staff.userId,
      away.venueId,
    ]);
    expect(await getStaffUser()).toEqual({
      ...home.staff,
      venueId: away.venueId,
      isNetworkAdmin: true,
    });

    await testDb().query("delete from staff_users where id = $1", [home.staff.userId]);
    expect(await getStaffUser()).toBeNull();
  });
});
