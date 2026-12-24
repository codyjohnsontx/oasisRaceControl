-- Oasis Race Control - staff accounts belong to a venue.
--
-- The owner's decision (2026-09-13): a staff account works for one venue, and
-- the original owner of Oasis is a network admin, who works with every venue's
-- rigs, laps, racers and rig monitor. The league panel, opening a round and
-- rolling a season work on the staff member's own venue, a network admin's
-- included (docs/deploy.md, Before adding a second venue).
-- This migration records which venue each thing staff act on belongs to:
--
--   venues                      one row, the venue that is running today
--   staff_users.venue_id        the venue the account works for
--   staff_users.is_network_admin  true for a network admin's account
--   rigs.venue_id               and through its rig, every stint and lap
--   leagues.venue_id            and through its league, every season and round
--   monitor_state.venue_id      the venue the rig monitor and its channel serve
--
-- The rule that reads them is apps/web/src/lib/staff-venue.ts. Drivers get no
-- venue: a driver is one person wherever they race, and which staff may act on
-- them follows from where they have checked in.
--
-- Every existing row is given today's venue, and nobody is made a network
-- admin: this file cannot know which account is the owner's, so it does not
-- guess. The owner sets it with the statement in docs/deploy.md.
--
-- Inserts that do not name a venue keep working while there is one venue
-- (default_venue_id), so the deployment before this one, the seed and the
-- documented SQL for adding staff and rigs are all unaffected. Once a second
-- venue exists the default is null and such an insert is refused by the not
-- null constraint, rather than filed under a venue nobody chose.
--
-- Additive: one table, one function and five columns; no existing value is
-- changed. Each ADD COLUMN takes a brief ACCESS EXCLUSIVE lock on a table of
-- at most a few dozen rows and does not rewrite it, but `rigs` is written by
-- every heartbeat and check-in, so apply it outside an event. A database ahead
-- of the code is harmless. A database behind it fails every staff sign-in and
-- staff page, and the build gate refuses that deploy (docs/deploy.md).

create table venues (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  created_at timestamptz not null default now()
);

insert into venues (name) values ('Oasis Sim Racing');

-- The venue, while there is exactly one; null as soon as there are two.
create function default_venue_id() returns uuid
language sql stable as $$
  select id from venues where (select count(*) from venues) = 1
$$;

alter table staff_users
  add column venue_id uuid not null default default_venue_id() references venues (id),
  add column is_network_admin boolean not null default false;

alter table rigs
  add column venue_id uuid not null default default_venue_id() references venues (id);

alter table leagues
  add column venue_id uuid not null default default_venue_id() references venues (id);

-- Nullable, unlike the others: the evaluator recreates this row if it is ever
-- missing, and must not fail to. With no venue it watches every rig and only a
-- network admin may use it.
alter table monitor_state
  add column venue_id uuid default default_venue_id() references venues (id);
