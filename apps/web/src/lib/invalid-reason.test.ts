import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { INVALID_REASONS, describeInvalidReason } from "./invalid-reason";

const MIGRATIONS = resolve(__dirname, "../../../../db/migrations");

/** Every label the migrations put in the database's `invalid_reason` enum. */
function databaseReasons(): string[] {
  const sql = readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => readFileSync(resolve(MIGRATIONS, file), "utf8"))
    .join("\n");
  const created = sql.match(/create type invalid_reason as enum \(([^)]*)\)/)?.[1] ?? "";
  return [
    ...[...created.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]),
    ...[
      ...sql.matchAll(/alter type invalid_reason add value (?:if not exists )?'([A-Z_]+)'/g),
    ].map((m) => m[1]),
  ];
}

const GENERAL = { sentence: "This lap did not count", short: "Did not count" };

describe("describeInvalidReason", () => {
  it("covers exactly the reasons the database allows", () => {
    const allowed = databaseReasons();
    expect(allowed).toContain("OFF_TRACK");
    expect(allowed).toContain("UNATTRIBUTED");
    expect([...INVALID_REASONS].sort()).toEqual(allowed.sort());
  });

  it("words every reason, and none of them as a code", () => {
    for (const reason of INVALID_REASONS) {
      const words = describeInvalidReason(reason);
      expect(words, reason).not.toEqual(GENERAL);
      for (const text of [words.sentence, words.short]) {
        expect(text, reason).toMatch(/^[A-Z][a-z]/);
        expect(text, reason).not.toMatch(/_|[A-Z]{2}/);
      }
      // A staff row and a league lap have room for a few words only.
      expect(words.short.length, reason).toBeLessThanOrEqual(24);
    }
  });

  it("names the rule for the reasons laps are stored with", () => {
    expect(describeInvalidReason("WRONG_CAR").sentence).toBe("Did not count: another car than the featured one");
    expect(describeInvalidReason("WRONG_TRACK_CONFIGURATION").sentence).toBe(
      "Did not count: another track or layout than the featured one",
    );
    expect(describeInvalidReason("INCIDENT_LIMIT_EXCEEDED").sentence).toBe(
      "Did not count: more incidents than the limit allowed",
    );
    expect(describeInvalidReason("INCOMPLETE_LAP").sentence).toBe(
      "Did not count: the time is too short for a full lap",
    );
    expect(describeInvalidReason("MANUALLY_INVALIDATED").sentence).toBe(
      "Did not count: switched off by staff",
    );
  });

  it("gives a plain general sentence for a reason it does not know, or none", () => {
    for (const reason of ["SOME_NEW_RULE", "constructor", "", null]) {
      expect(describeInvalidReason(reason)).toEqual(GENERAL);
    }
  });
});
