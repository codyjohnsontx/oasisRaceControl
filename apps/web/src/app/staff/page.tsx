import { unstable_cache } from "next/cache";
import { redirect } from "next/navigation";
import { query, queryOne } from "@/lib/db";
import { getStaffUser } from "@/lib/staff";
import { inVenueSql, staffCanUseMonitor, venueParams } from "@/lib/staff-venue";
import { staffBoardLink } from "@/lib/board-ticket";
import { boardName } from "@/lib/monitor/event-mode";
import { tvHostKeys } from "@/lib/tv-host-logo";
import { venueMonthName, venueToday } from "@/lib/venue";
import {
  countRoundDrivers,
  getActiveSeason,
  getOpenRound,
  listSeasonRounds,
} from "@/lib/league-queries";
import { getRaceReview } from "@/lib/race-results";
import type { ComboOption } from "@/components/staff-league-panel";
import { listUnattributedLaps } from "@/lib/unattributed-laps";
import {
  StaffDashboard,
  type RigStatusRow,
  type StaffLapRow,
} from "@/components/staff-dashboard";

/**
 * Combos the venue has actually run, so opening a round is picking from a list
 * rather than retyping "Spa-Francorchamps" on a busy Wednesday. Most recently
 * run first and bounded to a season of history: staff want the combos currently
 * in rotation, not the alphabetically-first sixty ever.
 *
 * Cached rather than recomputed per render. This aggregates a quarter of the
 * `laps` table to fill a datalist whose contents change a few times a week,
 * while every open staff tablet re-runs this page four times a minute
 * (`StaffDashboard` refreshes on a 15s timer) - so the cadence that matters is
 * how often the answer changes, not how often the dashboard repaints. The
 * venue is an argument, so it is part of the cache key.
 */
const listRecentCombos = unstable_cache(
  (venueId: string) =>
    query<ComboOption>(
      `select l.track_name, l.track_config, l.car_name
       from laps l join rigs r on r.id = l.rig_id
       where l.completed_at > now() - interval '90 days' and r.venue_id = $1
       group by l.track_name, l.track_config, l.car_name
       order by max(l.completed_at) desc
       limit 60`,
      [venueId],
    ),
  ["staff-league-combo-options"],
  { revalidate: 600 },
);

export default async function StaffPage() {
  const staff = await getStaffUser();
  if (!staff) redirect("/staff/login");

  // Failures throw to the error boundary — an empty dashboard that's actually
  // a failed query would mislead staff into thinking every rig is free.
  const [rigs, laps, unattributed, openRound, season, todaysCombo, usesMonitor] = await Promise.all([
    query<RigStatusRow>(
      `select v.* from v_rig_status v join rigs r on r.id = v.rig_id
       where ${inVenueSql("r.venue_id", 1)}
       order by v.rig_number`,
      venueParams(staff),
    ),
    query<StaffLapRow>(
      `select l.id, l.lap_time_ms, l.is_valid, l.invalid_reason, l.track_name,
              l.car_name, l.completed_at, d.id as driver_id,
              d.display_name as driver_name, r.rig_number
       from laps l
       join drivers d on d.id = l.driver_id
       join rigs r on r.id = l.rig_id
       where ${inVenueSql("r.venue_id", 1)}
       order by l.completed_at desc
       limit 30`,
      venueParams(staff),
    ),
    // Laps nobody can be credited with, whatever the reason. They are stored
    // invalid and cannot rank (db/migrations/0003); this list is how staff find
    // out they exist at all. Read-only for now: attributing one to a driver is a
    // separate piece of work.
    listUnattributedLaps(staff),
    getOpenRound(staff.venueId),
    getActiveSeason(staff.venueId),
    queryOne<ComboOption>(
      `select track_name, track_config, car_name
       from featured_combos where combo_date = $1`,
      [venueToday()],
    ),
    staffCanUseMonitor(staff),
  ]);

  const [recentRounds, openRoundDrivers, raceReview, comboOptions, boardLinks] =
    await Promise.all([
      season ? listSeasonRounds(season.id) : Promise.resolve([]),
      openRound ? countRoundDrivers(openRound.id) : Promise.resolve(0),
      openRound ? getRaceReview(openRound.id) : Promise.resolve(null),
      listRecentCombos(staff.venueId),
      // Only a board opened from one of these reports to the rig monitor
      // (lib/board-ticket.ts); the public /tv and /tv?event=1 never do. An
      // event board switches the monitor's event mode, so staff of a venue the
      // monitor does not serve are given none.
      Promise.all(
        (!usesMonitor ? [] : [
          { mode: "rotation" as const, host: null },
          ...[null, ...tvHostKeys()].map((host) => ({ mode: "event" as const, host })),
        ]).map(async (board) => ({
          label: boardName(board),
          href: await staffBoardLink(board.mode, board.host),
        })),
      ),
    ]);

  return (
    <StaffDashboard
      unattributedLaps={unattributed.laps}
      unattributedLapTotal={unattributed.total}
      staffName={staff.displayName}
      rigs={rigs}
      laps={laps}
      boardLinks={boardLinks}
      league={{
        seasonName: season?.name ?? null,
        nextSeasonName: venueMonthName(),
        openRound,
        openRoundDrivers,
        raceReview,
        recentRounds: recentRounds.slice(0, 6),
        comboOptions,
        todaysCombo,
      }}
    />
  );
}
