-- Read-only proof that db/migrations/0012_staff_venue_scope.sql is applied
-- exactly.
--
-- The migration runner and the build gate compare filenames, never content, so
-- "0012 is in schema_migrations" does not prove the objects match the file.
-- This compares the table, the function and the columns the migration adds with
-- what the file creates. Run it against the hosted database after applying
-- (docs/deploy.md); every row must say ok = t.
--
-- It is ONE statement on purpose, like 0011's: Neon's SQL Editor shows only
-- the last statement's result, so there is no transaction wrapper around it.
-- It is read-only without one: a single SELECT over catalogs. Anything missing
-- reads as ok = f, with what is there in `actual`.
--
-- The expected values are pinned by an integration test
-- (src/test/migration-upgrade.integration.test.ts runs this file against a
-- database upgraded to 0012), so editing the migration without updating them
-- fails the suite. They are plain text rather than hashes, so a mismatch can be
-- read where it is.

with fingerprints (check_name, expected, actual) as (
  values
    (
      'bookkeeping',
      '0012_staff_venue_scope.sql',
      (select version from schema_migrations where version = '0012_staff_venue_scope.sql')
    ),
    (
      'venues table',
      'id uuid NO gen_random_uuid(), name text NO -, created_at timestamp with time zone NO now()',
      (select string_agg(
                concat_ws(' ', column_name, data_type, is_nullable, coalesce(column_default, '-')),
                ', ' order by ordinal_position)
       from information_schema.columns
       where table_schema = 'public' and table_name = 'venues')
    ),
    (
      'added columns',
      'leagues.venue_id uuid NO default_venue_id(), '
        || 'monitor_state.venue_id uuid YES default_venue_id(), '
        || 'rigs.venue_id uuid NO default_venue_id(), '
        || 'staff_users.is_network_admin boolean NO false, '
        || 'staff_users.venue_id uuid NO default_venue_id()',
      (select string_agg(
                concat_ws(' ', table_name || '.' || column_name, data_type, is_nullable,
                          coalesce(column_default, '-')),
                ', ' order by table_name::text collate "C", column_name::text collate "C")
       from information_schema.columns
       where table_schema = 'public'
         and (table_name, column_name) in (
           ('leagues', 'venue_id'), ('monitor_state', 'venue_id'), ('rigs', 'venue_id'),
           ('staff_users', 'venue_id'), ('staff_users', 'is_network_admin')))
    ),
    (
      'venues constraints',
      'venues_name_key UNIQUE (name), venues_pkey PRIMARY KEY (id)',
      -- Without Postgres 18's NOT NULL rows (contype 'n'), as 0009's does.
      (select string_agg(conname || ' ' || pg_get_constraintdef(oid), ', ' order by conname::text collate "C")
       from pg_constraint
       where conrelid = to_regclass('public.venues') and contype <> 'n')
    ),
    (
      'keys to venues',
      'leagues FOREIGN KEY (venue_id) REFERENCES venues(id), '
        || 'monitor_state FOREIGN KEY (venue_id) REFERENCES venues(id), '
        || 'rigs FOREIGN KEY (venue_id) REFERENCES venues(id), '
        || 'staff_users FOREIGN KEY (venue_id) REFERENCES venues(id)',
      -- An unvalidated key says so in its definition.
      (select string_agg(conrelid::regclass || ' ' || pg_get_constraintdef(oid), ', '
                order by conrelid::regclass::text collate "C")
       from pg_constraint
       where contype = 'f' and confrelid = to_regclass('public.venues'))
    ),
    (
      'default venue function',
      'select id from venues where (select count(*) from venues) = 1',
      (select btrim(regexp_replace(prosrc, '\s+', ' ', 'g'))
       from pg_proc where oid = to_regprocedure('public.default_venue_id()'))
    )
)
select check_name, actual is not distinct from expected as ok, expected, actual
from fingerprints;
