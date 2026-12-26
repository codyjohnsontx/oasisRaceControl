-- Read-only proof that db/migrations/0013_pin_attempts_by_address.sql is
-- applied exactly.
--
-- The migration runner and the build gate compare filenames, never content, so
-- "0013 is in schema_migrations" does not prove the objects match the file.
-- This compares every definition the migration creates with the file's own. Run
-- it against the hosted database after applying (docs/deploy.md); every row must
-- say ok = t. A missing table or constraint reads as ok = f with an empty
-- `actual`.
--
-- It is ONE statement on purpose: Neon's SQL Editor shows only the last
-- statement's result, so there is no transaction wrapper around it. It is
-- read-only without one: a single SELECT over catalogs.
--
-- The expected values are pinned by an integration test
-- (src/app/api/auth/login/route.integration.test.ts runs this file against a
-- freshly migrated database), so editing the migration without updating them
-- fails the suite.

with fingerprints (check_name, expected, actual) as (
  values
    (
      'bookkeeping',
      '0013_pin_attempts_by_address.sql',
      (select version from schema_migrations where version = '0013_pin_attempts_by_address.sql')
    ),
    (
      'columns',
      'driver_id|uuid|NO|, address_hash|text|NO|, fail_count|integer|NO|0, '
        || 'locked_until|timestamp with time zone|YES|, '
        || 'updated_at|timestamp with time zone|NO|now()',
      (select string_agg(
                concat_ws('|', column_name, data_type, is_nullable, coalesce(column_default, '')),
                ', ' order by ordinal_position)
       from information_schema.columns
       where table_schema = 'public' and table_name = 'pin_attempts_by_address'
         and column_name in ('driver_id', 'address_hash', 'fail_count', 'locked_until', 'updated_at'))
    ),
    (
      'primary key',
      'PRIMARY KEY (driver_id, address_hash)',
      (select pg_get_constraintdef(oid) from pg_constraint
       where conrelid = to_regclass('public.pin_attempts_by_address') and contype = 'p')
    ),
    (
      'driver foreign key',
      'FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE CASCADE',
      (select pg_get_constraintdef(oid) from pg_constraint
       where conrelid = to_regclass('public.pin_attempts_by_address') and contype = 'f'
         and conname = 'pin_attempts_by_address_driver_id_fkey')
    )
)
select check_name, actual is not distinct from expected as ok, expected, actual
from fingerprints;
