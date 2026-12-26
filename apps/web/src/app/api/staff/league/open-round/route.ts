import { z } from "zod";
import { isUniqueViolation } from "@/lib/db";
import { getOpenRound, openLeagueRound } from "@/lib/league-queries";
import { getStaffUser, writeAudit } from "@/lib/staff";
import { parseJsonBody, refuseCrossOriginRequest } from "@/lib/http";

const body = z.object({
  trackName: z.string().trim().min(1).max(120),
  trackConfig: z.string().trim().max(120).nullish(),
  carName: z.string().trim().min(1).max(120),
  name: z.string().trim().max(80).nullish(),
  incidentLimit: z.number().int().min(0).max(99).default(0),
});

/**
 * Open tonight's league round against a chosen combo.
 *
 * Side effect worth knowing about: this also sets today's featured combo to
 * the round's combo. Lap validity (src/lib/validity.ts) is judged against the
 * featured combo at ingestion time, so without this a league round on a
 * different combo than the day's featured one would mark every league lap
 * invalid. Laps already logged today keep the validity they were given, and
 * closing the round puts whatever the combo was back (see closeLeagueRound).
 */
export async function POST(request: Request) {
  const refused = refuseCrossOriginRequest(request);
  if (refused) return refused;

  const staff = await getStaffUser();
  if (!staff) return Response.json({ error: "forbidden" }, { status: 403 });

  const input = await parseJsonBody(request, body);
  if (input instanceof Response) return input;

  // The schema already trimmed these, so an all-whitespace layout arrives as ""
  // and normalizes to null here.
  const trackConfig = input.trackConfig || null;

  try {
    // Inside the try like every other query here: a database failure while
    // checking must come back as this route's JSON error contract, not as a
    // bodyless Next 500 the staff panel reads as an undefined error.
    const alreadyOpen = await getOpenRound(staff.venueId);
    if (alreadyOpen) {
      return Response.json(
        { error: "round_already_open", roundId: alreadyOpen.id },
        { status: 409 },
      );
    }

    const round = await openLeagueRound({
      venueId: staff.venueId,
      name: input.name || null,
      trackName: input.trackName,
      trackConfig,
      carName: input.carName,
      incidentLimit: input.incidentLimit,
    });

    await writeAudit({
      staffUserId: staff.userId,
      action: "open_league_round",
      targetType: "league_round",
      targetId: round.id,
      detail: {
        seasonId: round.seasonId,
        roundNumber: round.roundNumber,
        trackName: input.trackName,
        trackConfig,
        carName: input.carName,
        incidentLimit: input.incidentLimit,
      },
    });

    return Response.json({ roundId: round.id, roundNumber: round.roundNumber });
  } catch (error) {
    // Two staff opening a round at the same moment: one_open_round_venue_wide
    // rejects the loser rather than leaving laps ambiguous. The index is still
    // one round for the whole database, so a round open at another venue is
    // refused here too - with no round id, which would be that venue's.
    if (isUniqueViolation(error)) {
      return Response.json({ error: "round_already_open" }, { status: 409 });
    }
    console.error("[staff/league/open-round] failed", (error as Error).message);
    return Response.json({ error: "server_error" }, { status: 500 });
  }
}
