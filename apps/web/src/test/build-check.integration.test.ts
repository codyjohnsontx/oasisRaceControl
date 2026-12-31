import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { safeTestDatabaseUrl } from "./db-guard";
import { closeTestDb, describeDb, resetDb, seedRig, testDb } from "./db";

/**
 * `scripts/check-migrations.ts`, run as the build runs it, against databases
 * holding the real `db/seed.sql`. Loading the file rather than repeating its
 * values is what keeps the check and the seed from drifting apart.
 */

const WEB_DIR = join(__dirname, "..", "..");
const DB_DIR = join(WEB_DIR, "..", "..", "db");

const PRODUCTION = { VERCEL: "1", VERCEL_ENV: "production" };
const PREVIEW = { VERCEL: "1", VERCEL_ENV: "preview" };

const STAFF = "staff account";
const RIG_KEY = "rig key";
const CHECK_IN_CODE = "check-in code";
const KINDS = [STAFF, RIG_KEY, CHECK_IN_CODE];

/** Runs the check with only the build variables given, whatever this shell has. */
function runCheck(build: Record<string, string>): Promise<{ code: number; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: safeTestDatabaseUrl()! };
  for (const name of ["VERCEL", "VERCEL_ENV", "SKIP_MIGRATION_CHECK"]) delete env[name];
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "scripts/check-migrations.ts"],
      { cwd: WEB_DIR, env: { ...env, ...build } },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr }),
    );
  });
}

/** Loads db/seed.sql, then takes out every kind of value but the ones named. */
async function seedOnly(...kinds: string[]): Promise<void> {
  const db = testDb();
  await db.query(readFileSync(join(DB_DIR, "seed.sql"), "utf8"));
  if (!kinds.includes(STAFF)) await db.query("delete from staff_users");
  if (!kinds.includes(RIG_KEY)) await db.query("update rigs set agent_token_hash = null");
  if (!kinds.includes(CHECK_IN_CODE)) await db.query("delete from rig_qr_tokens");
}

async function addStaff(email: string, password: string): Promise<void> {
  await testDb().query(
    "insert into staff_users (email, password_hash, display_name) values ($1, $2, 'Staff')",
    [email, await bcrypt.hash(password, 4)],
  );
}

function expectRefused(result: { code: number; output: string }, kinds: string[]): void {
  expect(result.code, result.output).toBe(1);
  for (const kind of KINDS) {
    if (kinds.includes(kind)) expect(result.output).toContain(kind);
    else expect(result.output).not.toContain(kind);
  }
  // A build log is not the place for a value, whichever kind was found.
  expect(result.output).not.toMatch(/oasis\.test|oasis-staff|dev-rig|demo-rig|\$2|[0-9a-f]{64}/);
}

describeDb("the build's database check and db/seed.sql", () => {
  beforeAll(async () => {
    // The suite's global setup applies the files without recording them.
    await testDb().query(
      "create table schema_migrations (version text primary key, applied_at timestamptz not null default now())",
    );
    await testDb().query("insert into schema_migrations (version) select unnest($1::text[])", [
      readdirSync(join(DB_DIR, "migrations")).filter((file) => file.endsWith(".sql")),
    ]);
  });
  beforeEach(resetDb);
  afterAll(async () => {
    await testDb().query("drop table if exists schema_migrations");
    await closeTestDb();
  });

  it.each(KINDS)("refuses a production build that finds only the seed's %s", async (kind) => {
    await seedOnly(kind);
    expectRefused(await runCheck(PRODUCTION), [kind]);
  });

  it("names every kind it finds in one refusal", async () => {
    await seedOnly(...KINDS);
    expectRefused(await runCheck(PRODUCTION), KINDS);
  });

  it("refuses the seed's staff password under another email", async () => {
    await addStaff("manager@example.com", "oasis-staff-demo");
    expectRefused(await runCheck(PRODUCTION), [STAFF]);
  });

  it("passes a production build whose rigs and staff have their own values", async () => {
    await seedRig(1);
    await addStaff("manager@example.com", "a password of its own");
    const result = await runCheck(PRODUCTION);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("migration check ok");
  });

  it("passes a production build once a seed check-in code is inactive", async () => {
    await seedOnly(CHECK_IN_CODE);
    await testDb().query("update rig_qr_tokens set active = false");
    const result = await runCheck(PRODUCTION);
    expect(result.code, result.output).toBe(0);
  });

  it.each([
    ["preview", PREVIEW],
    ["local", {}],
  ])("lets a %s build use the seed", async (_name, build) => {
    await seedOnly(...KINDS);
    const result = await runCheck(build);
    expect(result.code, result.output).toBe(0);
    for (const kind of KINDS) expect(result.output).not.toContain(kind);
  });
});
