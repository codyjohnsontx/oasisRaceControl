import type { PoolClient } from "pg";
import { db } from "./db";
import type { StaffUser } from "./staff";

/**
 * Which venue's data a staff member may see and change: their own venue's, and
 * for a network admin every venue's rigs, laps, racers and rig monitor. This is
 * the one place the rule lives.
 *
 * A route that takes an id asks `staffCanReach` before it touches the row, and
 * answers a refusal exactly as it answers an id that does not exist, so the
 * answer never says whether another venue holds that record. A query that lists
 * things adds `inVenueSql` (or `driverInVenueSql`) and `venueParams`. Work that
 * names no target - opening a round, rolling the season - is done for the staff
 * member's own venue, a network admin's included, and so is the staff page's
 * league panel.
 */

type VenueStaff = Pick<StaffUser, "venueId" | "isNetworkAdmin">;

/** The two parameters both SQL conditions below read, at `$at` and `$at+1`. */
export function venueParams(staff: VenueStaff): [boolean, string] {
  return [staff.isNetworkAdmin, staff.venueId];
}

/** SQL: `venue` (a column) is one this staff member may see. */
export function inVenueSql(venue: string, at: number): string {
  return `($${at}::boolean or ${venue} = $${at + 1}::uuid)`;
}

/**
 * SQL: `driverId` (a column) is a driver this staff member may see. Drivers
 * have no venue of their own, so it is anyone who has checked in at the venue,
 * and anyone who has not checked in anywhere yet - a racer who has just
 * registered and already forgotten their PIN is standing at some counter.
 */
export function driverInVenueSql(driverId: string, at: number): string {
  return `($${at}::boolean
    or not exists (select 1 from rig_assignments va where va.driver_id = ${driverId})
    or exists (select 1 from rig_assignments va join rigs vr on vr.id = va.rig_id
               where va.driver_id = ${driverId} and vr.venue_id = $${at + 1}::uuid))`;
}

const TARGETS = {
  rig: `rigs r where r.id = $1 and ${inVenueSql("r.venue_id", 2)}`,
  lap: `laps l join rigs r on r.id = l.rig_id where l.id = $1 and ${inVenueSql("r.venue_id", 2)}`,
  driver: `drivers d where d.id = $1 and ${driverInVenueSql("d.id", 2)}`,
  round: `league_rounds lr
          join league_seasons s on s.id = lr.season_id
          join leagues lg on lg.id = s.league_id
          where lr.id = $1 and ${inVenueSql("lg.venue_id", 2)}`,
  monitor: `monitor_state m where m.id = $1 and ${inVenueSql("m.venue_id", 2)}`,
} as const;

/**
 * Whether `id` exists and this staff member may act on it. False says no more
 * than that. Pass a transaction's `client` to ask under a lock it holds.
 */
export async function staffCanReach(
  staff: VenueStaff,
  target: keyof typeof TARGETS,
  id: string,
  client: Pick<PoolClient, "query"> = db(),
): Promise<boolean> {
  const { rows } = await client.query(`select 1 from ${TARGETS[target]}`, [id, ...venueParams(staff)]);
  return rows.length > 0;
}

/** The rig monitor is one row, with one Discord channel, serving one venue. */
export function staffCanUseMonitor(staff: VenueStaff): Promise<boolean> {
  return staffCanReach(staff, "monitor", "1");
}
