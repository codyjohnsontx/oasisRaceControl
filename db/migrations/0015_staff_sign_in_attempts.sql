-- Oasis Race Control - staff sign-in tries counted per email and address.
--
-- One row counts the tries for one email from one network address, and one more
-- row, with an empty address_hash, counts them from every address together.
-- Both are written by `countStaffSignIn` and removed by `clearStaffSignIns`
-- (apps/web/src/lib/staff-sign-in-limit.ts), which also holds the limits.
--
-- There is no foreign key to staff_users: an email is counted as it was typed,
-- whether or not an account uses it, so the answer is the same for both.
--
-- Additive: one new table, nothing existing altered or rewritten. Apply it
-- before the code: a database ahead of the code is harmless (the previous
-- deployment never touches this table), a database behind it answers a staff
-- sign-in with 500, and the build gate refuses that deploy (docs/deploy.md).
-- Verify with db/verify/0015_staff_sign_in_attempts.sql.

create table staff_sign_in_attempts (
  -- sha256 of the lowercased email and of the address: keys of one length
  -- whatever was sent. Nothing reads them back.
  email_hash text not null,
  address_hash text not null,
  fail_count int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now(),
  primary key (email_hash, address_hash)
);
