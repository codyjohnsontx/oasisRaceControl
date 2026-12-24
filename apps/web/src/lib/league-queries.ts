import type { PoolClient } from "pg";
import { constraintName, query, queryOne, withTransaction } from "./db";
import { DRIVER_LAP_CAP, ROUND_LAP_CAP } from "./league";
import type { LeagueRound, LeagueSeason, RoundLap, RoundResult } from "./league";
import { sweepRaceResultsTx } from "./race-results";
import { venueMonthName } from "./venue";

/**
 * Server-only league queries (imports pg). Kept separate from league.ts so
 * client components can import the shared types and pure helpers without
 * dragging the database driver into the browser bundle.
 *
 * Every lap-facing query goes through v_league_round_laps, which owns the
 * attribution rule (a round owns the laps that landed in its open window on
 * its combo). Nothing here re-derives that predicate.
 */

const ROUND_COLUMNS = `r.id, r.season_id, s.name as season_name, lg.name as league_name,
  r.round_number, r.name, to_char(r.round_date, 'YYYY-MM-DD') as round_date,
  r.track_name, r.track_config, r.car_name, r.incident_limit,
  r.opened_at, r.closed_at`;

const ROUND_FROM = `from league_rounds r
  join league_seasons s on s.id = r.season_id
  join leagues lg on lg.id = s.league_id`;

type RawRound = Omit<LeagueRound, "opened_at" | "closed_at"> & {
  opened_at: Date | string;
  closed_at: Date | string | null;
};

function normalizeRound(row: RawRound): LeagueRound {
  return {
    ...row,
    opened_at: new Date(row.opened_at).toISOString(),
    closed_at: row.closed_at ? new Date(row.closed_at).toISOString() : null,
  };
}

/** Tonight's round, if staff have one open. At most one exists in the whole
 *  database (enforced by the one_open_round_venue_wide index). Staff surfaces pass the
 *  staff member's venue and see only a round of its own league; the public
 *  ones pass nothing. */
export async function getOpenRound(venueId?: string): Promise<LeagueRound | null> {
  const row = await queryOne<RawRound>(
    `select ${ROUND_COLUMNS} ${ROUND_FROM}
     where r.closed_at is null and ($1::uuid is null or lg.venue_id = $1)`,
    [venueId ?? null],
  );
  return row ? normalizeRound(row) : null;
}

export async function getRound(roundId: string): Promise<LeagueRound | null> {
  const row = await queryOne<RawRound>(
    `select ${ROUND_COLUMNS} ${ROUND_FROM} where r.id = $1`,
    [roundId],
  );
  return row ? normalizeRound(row) : null;
}

/** The season currently running, or null before staff have ever opened a round.
 *  `venueId` as for getOpenRound; without it, the latest-started open season of
 *  any venue's league. */
export async function getActiveSeason(venueId?: string): Promise<LeagueSeason | null> {
  return queryOne<LeagueSeason>(
    `select s.id, s.league_id, lg.name as league_name, s.name,
            to_char(s.started_on, 'YYYY-MM-DD') as started_on,
            to_char(s.ended_on, 'YYYY-MM-DD') as ended_on
     from league_seasons s
     join leagues lg on lg.id = s.league_id
     where s.ended_on is null and ($1::uuid is null or lg.venue_id = $1)
     order by s.started_on desc, s.created_at desc
     limit 1`,
    [venueId ?? null],
  );
}

export async function getSeason(seasonId: string): Promise<LeagueSeason | null> {
  return queryOne<LeagueSeason>(
    `select s.id, s.league_id, lg.name as league_name, s.name,
            to_char(s.started_on, 'YYYY-MM-DD') as started_on,
            to_char(s.ended_on, 'YYYY-MM-DD') as ended_on
     from league_seasons s
     join leagues lg on lg.id = s.league_id
     where s.id = $1`,
    [seasonId],
  );
}

/** A season's rounds, newest first (that is the order the standings page and
 *  the staff panel both want). */
export async function listSeasonRounds(seasonId: string): Promise<LeagueRound[]> {
  const rows = await query<RawRound>(
    `select ${ROUND_COLUMNS} ${ROUND_FROM}
     where r.season_id = $1
     order by r.round_number desc`,
    [seasonId],
  );
  return rows.map(normalizeRound);
}

/**
 * The ranked field for a set of rounds. One query serves both the round view
 * (`scope: "round"`) and season standings (`scope: "season"`) so the two can
 * never disagree about who finished where.
 *
 * The field is every driver with a lap attributed to the round or an entry in
 * its race result (v_league_race_results, which owns which captured rows are
 * the round's race; lib/race-results.ts is the only writer).
 * Attribution ignores validity, so a driver who binned every lap is still on
 * the board with position null. Banned/flagged drivers are filtered out BEFORE
 * ranking, so they never occupy a position.
 *
 * A round with any race result row is `raced` and placed by it: finishers in
 * the recorded order, numbered 1..n whatever numbers iRacing gave them, since
 * a car nobody was signed in to leaves a gap and two rigs can briefly report
 * one place. A car the flag capture recorded goes ahead of one only the close
 * sweep found - that car never reached the flag - and laps completed break a
 * repeated place. Everyone else in a raced round is unplaced. A round with no
 * race result is ranked by best valid lap, exactly as every round was before.
 *
 * Qualifying is the laps completed before the round's race began - the start
 * of its race session (v_league_race_session) - or every lap when the round
 * has no race.
 * The start is the server's clock and lap times are the rig's; iRacing grids
 * and paces the field between the end of qualifying and the green, so ordinary
 * clock skew does not move a lap across it.
 */
async function queryRoundResults(
  scope: "round" | "season",
  id: string,
): Promise<RoundResult[]> {
  const scopeClause = scope === "round" ? "id = $1" : "season_id = $1";

  return query<RoundResult>(
    `with r as (
       select id, round_number from league_rounds where ${scopeClause}
     ),
     rl as (
       select l.* from v_league_round_laps l join r on r.id = l.round_id
     ),
     res as (
       select rr.* from v_league_race_results rr join r on r.id = rr.round_id
     ),
     race_start as (
       select rs.round_id, rs.started_at
       from v_league_race_session rs join r on r.id = rs.round_id
     ),
     field as (
       select f.round_id, f.driver_id, d.display_name
       from (select round_id, driver_id from rl
             union
             select round_id, driver_id from res) f
       join drivers d on d.id = f.driver_id and d.status = 'active'
     ),
     counts as (
       select f.round_id, f.driver_id,
              count(rl.lap_id)::int as lap_count,
              (count(rl.lap_id) filter (where rl.is_valid))::int as valid_lap_count,
              (count(rl.lap_id) filter (
                where rs.started_at is null or rl.completed_at < rs.started_at
              ))::int as qualifying_lap_count
       from field f
       left join rl on rl.round_id = f.round_id and rl.driver_id = f.driver_id
       left join race_start rs on rs.round_id = f.round_id
       group by f.round_id, f.driver_id
     ),
     best as (
       select distinct on (rl.round_id, rl.driver_id)
         rl.round_id, rl.driver_id, rl.lap_time_ms, rl.completed_at
       from rl
       where rl.is_valid
       order by rl.round_id, rl.driver_id, rl.lap_time_ms asc, rl.completed_at asc, rl.lap_id asc
     ),
     quali as (
       select distinct on (rl.round_id, rl.driver_id)
         rl.round_id, rl.driver_id, rl.lap_time_ms, rl.completed_at
       from rl
       left join race_start rs on rs.round_id = rl.round_id
       where rl.is_valid and (rs.started_at is null or rl.completed_at < rs.started_at)
       order by rl.round_id, rl.driver_id, rl.lap_time_ms asc, rl.completed_at asc, rl.lap_id asc
     ),
     ranked as (
       select f.round_id, f.driver_id, f.display_name,
              exists (select 1 from res where res.round_id = f.round_id) as raced,
              case when b.lap_time_ms is null then null else
                row_number() over (
                  partition by f.round_id
                  order by b.lap_time_ms asc nulls last, b.completed_at asc, f.display_name asc
                )::int
              end as lap_position,
              case when x.finish_position is null then null else
                row_number() over (
                  partition by f.round_id
                  order by x.finish_position is null, x.source = 'close',
                           x.finish_position asc, x.laps_completed desc nulls last,
                           f.display_name asc
                )::int
              end as race_position,
              b.lap_time_ms as best_lap_ms,
              q.lap_time_ms as qualifying_lap_ms,
              case when q.lap_time_ms is null then null else
                row_number() over (
                  partition by f.round_id
                  order by q.lap_time_ms asc nulls last, q.completed_at asc, f.display_name asc
                )::int
              end as qualifying_position,
              x.source as finish_source
       from field f
       left join best b on b.round_id = f.round_id and b.driver_id = f.driver_id
       left join quali q on q.round_id = f.round_id and q.driver_id = f.driver_id
       left join res x on x.round_id = f.round_id and x.driver_id = f.driver_id
     )
     select r.id as round_id, r.round_number,
            k.driver_id, k.display_name::text as display_name,
            case when k.raced then k.race_position else k.lap_position end as position,
            c.lap_count, c.valid_lap_count,
            k.best_lap_ms, k.raced, k.qualifying_lap_ms, k.qualifying_position,
            c.qualifying_lap_count,
            k.finish_source
     from ranked k
     join r on r.id = k.round_id
     join counts c on c.round_id = k.round_id and c.driver_id = k.driver_id
     order by r.round_number asc, position asc nulls last,
              k.qualifying_position asc nulls last, k.display_name asc`,
    [id],
  );
}

/** One round's full field, placed by its race or by best valid lap. Drivers
 *  not placed come last with position null. */
export function getRoundField(roundId: string): Promise<RoundResult[]> {
  return queryRoundResults("round", roundId);
}

/** Every round result in a season - the input to computeSeasonStandings(). */
export function getSeasonRoundResults(seasonId: string): Promise<RoundResult[]> {
  return queryRoundResults("season", seasonId);
}

/**
 * Laps attributed to a round, oldest first (the order they were driven).
 * Invalid laps are included - seeing which laps were binned is half the point
 * of the comparison view. Pass driverIds to fetch just those drivers' laps;
 * one call covers every expanded row on the round page.
 *
 * The cap is a safety rail, but a reachable one: 25 rigs running two-minute
 * laps for a four-hour evening is roughly 3000 laps. So the query asks for one
 * row past the cap and reports whether it hit it - a comparison view that
 * quietly drops a driver's laps would be worse than one that says it is
 * showing a subset.
 *
 * Two budgets, both enforced. A request that names drivers budgets rows PER
 * DRIVER (DRIVER_LAP_CAP), which is why that cap is applied through a
 * per-driver row_number rather than a plain limit: one budget shared across the
 * named set is spent in `completed_at` order, so on a long night the drivers
 * still running come back with a short list or none at all - exactly the silent
 * short-list this cap exists to prevent, and the round page's poll asks for
 * every expanded row at once. ROUND_LAP_CAP then bounds the whole response
 * whatever it was asked for, because this is a public unauthenticated endpoint
 * polled every few seconds and `MAX_ROUND_DRIVERS` per-driver budgets multiply
 * out well past what any one response should carry. Reaching that ceiling takes
 * five or more expanded drivers on a round already past ROUND_LAP_CAP, where
 * the round page is already showing its truncation notice and a single tap
 * refetches that one driver on their own budget.
 */
export async function getRoundLaps(
  roundId: string,
  driverIds?: string[],
): Promise<{ laps: RoundLap[]; truncated: boolean }> {
  const perDriverCap = driverIds ? DRIVER_LAP_CAP : ROUND_LAP_CAP;
  const overallCap = ROUND_LAP_CAP;

  const rows = await query<Omit<RoundLap, "completed_at"> & { completed_at: Date | string }>(
    `with attributed as (
       select rl.lap_id as id, rl.driver_id, rl.lap_number, rl.lap_time_ms,
              rl.incident_delta, rl.is_valid, rl.invalid_reason, rl.completed_at,
              row_number() over (
                partition by rl.driver_id
                order by rl.completed_at asc, rl.lap_number asc nulls last, rl.lap_id asc
              ) as driver_lap_rank
       from v_league_round_laps rl
       join drivers d on d.id = rl.driver_id and d.status = 'active'
       where rl.round_id = $1
         and ($2::uuid[] is null or rl.driver_id = any ($2::uuid[]))
     )
     select id, driver_id, lap_number, lap_time_ms, incident_delta, is_valid,
            invalid_reason, completed_at
     from attributed
     where driver_lap_rank <= $3
     order by completed_at asc, lap_number asc nulls last, id asc
     limit $4`,
    [roundId, driverIds ?? null, perDriverCap, overallCap + 1],
  );

  const perDriver = new Map<string, number>();
  for (const row of rows) {
    perDriver.set(row.driver_id, (perDriver.get(row.driver_id) ?? 0) + 1);
  }
  // Either budget running out means what came back is a subset of what was
  // asked for, so say so rather than letting a caller treat a prefix as whole.
  const truncated =
    rows.length > overallCap ||
    [...perDriver.values()].some((count) => count >= perDriverCap);

  return {
    laps: rows.slice(0, overallCap).map((row) => ({
      ...row,
      completed_at: new Date(row.completed_at).toISOString(),
    })),
    truncated,
  };
}

/** How many drivers are in a round's field. Same rule as getRoundField, without
 *  paying for the ranking - the staff dashboard only shows the number. */
export async function countRoundDrivers(roundId: string): Promise<number> {
  const row = await queryOne<{ drivers: number }>(
    `select count(*)::int as drivers
     from (select driver_id from v_league_round_laps where round_id = $1
           union
           select driver_id from v_league_race_results where round_id = $1) f
     join drivers d on d.id = f.driver_id and d.status = 'active'`,
    [roundId],
  );
  return row?.drivers ?? 0;
}

/** The featured combo a round found in place before it pinned its own, as
 *  stored in league_rounds.prior_featured_combo. */
type PriorFeaturedCombo = {
  track_name: string;
  track_config: string | null;
  car_name: string;
  incident_limit: number;
};

const FEATURED_COMBO_UPSERT = `insert into featured_combos
    (combo_date, track_name, track_config, car_name, incident_limit)
  values ($1::date, $2, $3, $4, $5)
  on conflict (combo_date) do update
    set track_name = excluded.track_name,
        track_config = excluded.track_config,
        car_name = excluded.car_name,
        incident_limit = excluded.incident_limit`;

/** The season running in a venue's league ($1), locked against a concurrent roll. */
const LOCK_OPEN_SEASON = `select id, league_id, name from league_seasons
  where ended_on is null and league_id in (select id from leagues where venue_id = $1)
  order by started_on desc, created_at desc
  limit 1
  for update`;

/**
 * The season a venue's new rounds land in, creating its league and season on first use.
 * Staff never have to set up a league before opening round one; renaming
 * either row afterwards is a normal update.
 *
 * Runs on the caller's transaction, which is what makes the concurrent
 * first-open safe: two staff opening round one at the same moment each build a
 * league and a season, then collide on one_open_round_venue_wide when they
 * insert the round. The loser's whole transaction rolls back, so it leaves no
 * orphan league or season behind for getActiveSeason() to find later.
 */
async function ensureOpenSeasonTx(client: PoolClient, venueId: string): Promise<{ id: string }> {
  // `for update`, matching rollLeagueSeason's own lock, so opening a round and
  // rolling the month serialize instead of interleaving. Without it, opening a
  // round could read the season a concurrent roll was in the middle of ending
  // and attach tonight's round to a closed month, where /league would never
  // show it. Blocking here means we re-read after the roll commits and find
  // either its new season or none.
  const open = await client.query<{ id: string }>(LOCK_OPEN_SEASON, [venueId]);
  if (open.rows[0]) return open.rows[0];

  const league = await client.query<{ id: string }>(
    "select id from leagues where venue_id = $1 order by created_at asc limit 1",
    [venueId],
  );
  const leagueId =
    league.rows[0]?.id ??
    (
      await client.query<{ id: string }>(
        "insert into leagues (name, venue_id) values ($1, $2) returning id",
        ["Wednesday Night League", venueId],
      )
    ).rows[0].id;

  // Two openers can both reach here with no open season - or one can arrive
  // just as a roll commits its replacement. Whoever loses hits
  // one_open_season_per_league, which is NOT the "a round is already open"
  // condition the caller reports, so it is resolved here instead of surfacing:
  // the winner's season is exactly the one this round wanted. The savepoint is
  // what makes that possible, since an unhandled error would abort the whole
  // open-round transaction. one_open_round_venue_wide is deliberately left to
  // propagate - that one really does mean a round is already open.
  await client.query("savepoint ensure_open_season");
  try {
    const season = await client.query<{ id: string }>(
      "insert into league_seasons (league_id, name) values ($1, $2) returning id",
      [leagueId, venueMonthName()],
    );
    await client.query("release savepoint ensure_open_season");
    return season.rows[0];
  } catch (error) {
    if (constraintName(error) !== "one_open_season_per_league") throw error;
    await client.query("rollback to savepoint ensure_open_season");
    const raced = await client.query<{ id: string }>(LOCK_OPEN_SEASON, [venueId]);
    if (!raced.rows[0]) throw error;
    return raced.rows[0];
  }
}

/**
 * End the season a venue is running and start its next one, in one transaction so
 * the venue is never left with no open season for rounds to land in.
 *
 * A season is a calendar month, so this is a routine monthly job for whoever is
 * on shift, not a DBA operation - but the trigger stays explicitly human. The
 * name is the only thing derived from the calendar; nothing rolls a season over
 * on a date boundary by itself.
 *
 * Refuses while a round is open rather than orphaning tonight's round in a
 * season the standings no longer show.
 */
export async function rollLeagueSeason(venueId: string): Promise<
  | { status: "rolled"; endedSeasonId: string; endedSeasonName: string; seasonId: string; seasonName: string }
  | { status: "round_open"; roundId: string }
  | { status: "no_season" }
> {
  return withTransaction(async (client) => {
    // Locked before anything is written, so a double-tap on the venue tablet
    // ends one season rather than ending the replacement it just created: the
    // second transaction re-checks `ended_on is null` after taking the lock and
    // comes back empty.
    const current = await client.query<{ id: string; league_id: string; name: string }>(
      LOCK_OPEN_SEASON,
      [venueId],
    );
    const season = current.rows[0];
    if (!season) return { status: "no_season" as const };

    const open = await client.query<{ id: string }>(
      `select r.id from league_rounds r join league_seasons s on s.id = r.season_id
       where r.closed_at is null and s.league_id = $1
       limit 1`,
      [season.league_id],
    );
    if (open.rows[0]) {
      return { status: "round_open" as const, roundId: open.rows[0].id };
    }

    await client.query(
      "update league_seasons set ended_on = venue_today() where id = $1",
      [season.id],
    );

    const next = await client.query<{ id: string; name: string }>(
      "insert into league_seasons (league_id, name) values ($1, $2) returning id, name",
      [season.league_id, venueMonthName()],
    );

    return {
      status: "rolled" as const,
      endedSeasonId: season.id,
      endedSeasonName: season.name,
      seasonId: next.rows[0].id,
      seasonName: next.rows[0].name,
    };
  });
}

/**
 * Open tonight's round, in one transaction: the season it belongs to, the
 * round itself, the snapshot of the featured combo it is about to overwrite,
 * and the overwrite. Either the round exists with its combo pinned or nothing
 * happened - a half-open round would ingest the whole night's laps as
 * WRONG_CAR while the 409 guard blocked staff from reopening it.
 */
export async function openLeagueRound(input: {
  venueId: string;
  name: string | null;
  trackName: string;
  trackConfig: string | null;
  carName: string;
  incidentLimit: number;
}): Promise<{ id: string; roundNumber: number; seasonId: string }> {
  return withTransaction(async (client) => {
    const season = await ensureOpenSeasonTx(client, input.venueId);

    const inserted = await client.query<{
      id: string;
      round_number: number;
      round_date: string;
    }>(
      `insert into league_rounds
         (season_id, round_number, name, track_name, track_config, car_name,
          incident_limit, prior_featured_combo)
       select $1,
              coalesce(max(round_number), 0) + 1,
              $2, $3, $4, $5, $6,
              (select to_jsonb(prior)
               from (select track_name, track_config, car_name, incident_limit
                     from featured_combos where combo_date = venue_today()) prior)
       from league_rounds where season_id = $1
       returning id, round_number, to_char(round_date, 'YYYY-MM-DD') as round_date`,
      [
        season.id,
        input.name,
        input.trackName,
        input.trackConfig,
        input.carName,
        input.incidentLimit,
      ],
    );
    const round = inserted.rows[0];

    // round_date defaults to venue_today(), the same date the snapshot above
    // read, so the round overwrites and later restores one row.
    await client.query(FEATURED_COMBO_UPSERT, [
      round.round_date,
      input.trackName,
      input.trackConfig,
      input.carName,
      input.incidentLimit,
    ]);

    return { id: round.id, roundNumber: round.round_number, seasonId: season.id };
  });
}

/**
 * Close a round, record any race place still missing (sweepRaceResultsTx), and
 * put the featured combo back the way opening it found it -
 * restoring the venue's own combo if it had one, deleting the row if it had
 * none. Without this the round's combo stays pinned for the rest of the venue
 * day and every ordinary customer lap on other content is stored invalid and
 * drops off Fastest Tonight.
 *
 * All of it shares one transaction: a round whose combo was not restored
 * would be final with no control left to undo it, and the sweep must read the
 * race as it stood when the round closed. Returns null when the round is
 * already closed or unknown.
 */
export async function closeLeagueRound(roundId: string): Promise<{
  id: string;
  roundNumber: number;
  restoredCombo: PriorFeaturedCombo | null;
  racePlacesSwept: number;
} | null> {
  return withTransaction(async (client) => {
    const closed = await client.query<{
      id: string;
      round_number: number;
      round_date: string;
      prior_featured_combo: PriorFeaturedCombo | null;
    }>(
      `update league_rounds set closed_at = now()
       where id = $1 and closed_at is null
       returning id, round_number, to_char(round_date, 'YYYY-MM-DD') as round_date,
                 prior_featured_combo`,
      [roundId],
    );
    const round = closed.rows[0];
    if (!round) return null;

    const racePlacesSwept = await sweepRaceResultsTx(client, round.id);

    const prior = round.prior_featured_combo;
    if (prior) {
      await client.query(FEATURED_COMBO_UPSERT, [
        round.round_date,
        prior.track_name,
        prior.track_config,
        prior.car_name,
        prior.incident_limit,
      ]);
    } else {
      await client.query("delete from featured_combos where combo_date = $1::date", [
        round.round_date,
      ]);
    }

    return {
      id: round.id,
      roundNumber: round.round_number,
      restoredCombo: prior,
      racePlacesSwept,
    };
  });
}
