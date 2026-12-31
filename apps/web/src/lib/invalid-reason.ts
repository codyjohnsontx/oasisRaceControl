/**
 * Why a lap did not count, in words: the `invalid_reason` enum from
 * db/migrations (0001 creates it, 0003 adds UNATTRIBUTED) and what a screen
 * says for each value. The driver's page shows the sentence; a staff row and a
 * league lap have room for the short form only. No screen prints the code.
 *
 * Each text names the rule and claims no more than the code proves. A combo
 * mismatch is judged against the combo featured when the lap arrived
 * (computeValidity in ./validity.ts), which need not be tonight's by the time
 * somebody reads it, so no text says "tonight". The first group is what the app
 * stores today; nothing writes the second, but the database allows it.
 *
 * Pure, so a client component can import it.
 */
export type InvalidReasonWording = { sentence: string; short: string };

// A Map, not an object: the lookup key is a database string, and a plain
// object would resolve inherited keys like "constructor".
const WORDING = new Map<string, InvalidReasonWording>([
  [
    "INCIDENT_LIMIT_EXCEEDED",
    {
      sentence: "Did not count: more incidents than the limit allowed",
      short: "Over the incident limit",
    },
  ],
  [
    // One code for both: the track itself, or another layout of the same track.
    "WRONG_TRACK_CONFIGURATION",
    {
      sentence: "Did not count: another track or layout than the featured one",
      short: "Other track or layout",
    },
  ],
  [
    "WRONG_CAR",
    {
      sentence: "Did not count: another car than the featured one",
      short: "Not the featured car",
    },
  ],
  [
    // A time under MIN_LAP_TIME_MS.
    "INCOMPLETE_LAP",
    {
      sentence: "Did not count: the time is too short for a full lap",
      short: "Too short for a full lap",
    },
  ],
  [
    "MANUALLY_INVALIDATED",
    { sentence: "Did not count: switched off by staff", short: "Switched off by staff" },
  ],
  [
    // Not "nobody was checked in": the rig may not have heard of the check-in
    // yet. ./unattributed-cause.ts has the wording per cause.
    "UNATTRIBUTED",
    {
      sentence: "Did not count: not linked to a driver's check-in",
      short: "No check-in linked",
    },
  ],

  ["OFF_TRACK", { sentence: "Did not count: the car left the track", short: "Off track" }],
  [
    "PIT_LANE_LAP",
    { sentence: "Did not count: the lap went through the pit lane", short: "Pit lane lap" },
  ],
  [
    "SESSION_RESET",
    { sentence: "Did not count: the session was reset", short: "Session reset" },
  ],
  [
    "WRONG_CAR_CLASS",
    { sentence: "Did not count: another car class than the one set", short: "Other car class" },
  ],
  [
    "WRONG_SETUP_MODE",
    { sentence: "Did not count: another setup type than the one set", short: "Other setup type" },
  ],
  [
    "WRONG_CHALLENGE_CONFIGURATION",
    {
      sentence: "Did not count: other challenge settings than the ones set",
      short: "Other challenge settings",
    },
  ],
  [
    "DUPLICATE_EVENT",
    { sentence: "Did not count: this lap was already recorded", short: "Already recorded" },
  ],
]);

export const INVALID_REASONS: readonly string[] = [...WORDING.keys()];

/**
 * The words for a stored reason. A label this build does not know reads as a
 * general sentence: migrations are applied before the code that words them.
 */
export function describeInvalidReason(reason: string | null): InvalidReasonWording {
  return (
    WORDING.get(reason ?? "") ?? { sentence: "This lap did not count", short: "Did not count" }
  );
}
