-- Oasis Race Control - driver PIN tries counted per name and address.
--
-- pin_attempts keeps one count per driver, whoever is typing. This table adds
-- the count for one driver from one network address, so a run of wrong PINs
-- locks the name for that address only, and pin_attempts becomes the higher
-- limit on the name from every address together. Both are written by
-- `countPinAttempt` and removed by `clearPinAttempts`
-- (apps/web/src/lib/driver-auth.ts), which also holds the limits.
--
-- Additive: one new table, nothing existing altered or rewritten. Apply it
-- before the code: a database ahead of the code is harmless (the previous
-- deployment never touches this table), a database behind it answers a
-- driver's PIN sign-in and a staff PIN reset with 500, and the build gate
-- refuses that deploy (docs/deploy.md). Verify with
-- db/verify/0013_pin_attempts_by_address.sql.

create table pin_attempts_by_address (
  driver_id uuid not null references drivers (id) on delete cascade,
  -- sha256 of the address the request came from: a key of one length whatever
  -- the header held. Nothing reads it back.
  address_hash text not null,
  fail_count int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now(),
  primary key (driver_id, address_hash)
);
