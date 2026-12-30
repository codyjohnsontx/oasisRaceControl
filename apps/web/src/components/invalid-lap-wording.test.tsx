import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PortalLap } from "@/lib/laps";
import type { LeagueRound as Round, RoundLap, RoundResult } from "@/lib/league";
import type { StaffLapRow } from "./staff-dashboard";

/**
 * The three screens that list a lap that did not count: the driver's page, the
 * staff lap list and the league round. Each says why in words from
 * lib/invalid-reason.ts, as text on the page, and never prints the stored code.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

const { Portal } = await import("./portal");
const { StaffDashboard } = await import("./staff-dashboard");
const { LeagueRound } = await import("./league-round");

const COMPLETED_AT = "2026-10-07T19:00:00.000Z";

function driverPage(reason: string | null): string {
  const lap: PortalLap = {
    id: "lap-1",
    track_name: "Spa",
    track_config: null,
    car_name: "Ferrari 296 GT3",
    lap_number: 1,
    lap_time_ms: 136_000,
    is_valid: reason === null,
    invalid_reason: reason,
    completed_at: COMPLETED_AT,
  };
  return renderToStaticMarkup(
    <Portal displayName="Ana" isGuest={false} activeRigNumber={null} initialLaps={[lap]} />,
  );
}

function staffPage(reason: string | null): string {
  const lap: StaffLapRow = {
    id: "lap-1",
    lap_time_ms: 136_000,
    is_valid: reason === null,
    invalid_reason: reason,
    track_name: "Spa",
    car_name: "Ferrari 296 GT3",
    completed_at: COMPLETED_AT,
    driver_id: "driver-1",
    driver_name: "Ana",
    rig_number: 1,
  };
  return renderToStaticMarkup(
    <StaffDashboard
      staffName="Staff"
      rigs={[]}
      laps={[lap]}
      boardLinks={[]}
      unattributedLaps={[]}
      unattributedLapTotal={0}
      league={{
        seasonName: null,
        nextSeasonName: "October",
        openRound: null,
        openRoundDrivers: 0,
        raceReview: null,
        recentRounds: [],
        comboOptions: [],
        todaysCombo: null,
      }}
    />,
  );
}

function leagueRound(reason: string | null): string {
  const round: Round = {
    id: "round-1",
    season_id: "season-1",
    season_name: "October",
    league_name: "Oasis League",
    round_number: 1,
    name: null,
    round_date: "2026-10-07",
    track_name: "Spa",
    track_config: null,
    car_name: "Ferrari 296 GT3",
    incident_limit: 0,
    opened_at: "2026-10-07T18:00:00Z",
    closed_at: null,
  };
  const row: RoundResult = {
    round_id: round.id,
    round_number: 1,
    driver_id: "driver-1",
    display_name: "Ana",
    position: 1,
    best_lap_ms: null,
    lap_count: 1,
    valid_lap_count: 0,
    raced: false,
    qualifying_lap_ms: null,
    qualifying_position: null,
    qualifying_lap_count: 1,
    finish_source: null,
  };
  const lap: RoundLap = {
    id: "lap-1",
    driver_id: "driver-1",
    lap_number: 1,
    lap_time_ms: 136_000,
    incident_delta: 0,
    is_valid: reason === null,
    invalid_reason: reason,
    completed_at: COMPLETED_AT,
  };
  return renderToStaticMarkup(
    <LeagueRound
      round={round}
      initialField={[row]}
      initialLaps={{ "driver-1": [lap] }}
      initialTruncated={false}
      viewerDriverId="driver-1"
    />,
  );
}

describe("a lap that did not count", () => {
  it("says the rule in a visible sentence on the driver's page", () => {
    const html = driverPage("WRONG_CAR");
    expect(html).toContain(">Did not count: another car than the featured one<");
    expect(html).not.toContain("title=");
  });

  it("says it in a few words on a staff row and on a league lap", () => {
    expect(staffPage("WRONG_CAR")).toContain(">Not the featured car<");
    expect(leagueRound("WRONG_CAR")).toContain(">Not the featured car<");
  });

  it("falls back to general words on every screen, once, and never shows a code", () => {
    for (const html of [
      driverPage("SOME_NEW_RULE"),
      staffPage("SOME_NEW_RULE"),
      leagueRound("SOME_NEW_RULE"),
    ]) {
      expect(html.match(/did not count/gi)).toHaveLength(1);
      expect(html).not.toMatch(/some.new.rule/i);
    }
  });

  it("says nothing of the kind about a lap that counts", () => {
    for (const html of [driverPage(null), staffPage(null), leagueRound(null)]) {
      expect(html).not.toMatch(/did not count/i);
    }
  });
});
